import { randomUUID } from "node:crypto";
import {
  domainSnapshot,
  nextSnapshotTires,
  type SnapshotRoster,
  type SnapshotTires,
  snapshotRoster,
} from "@pitcrew/core";
import {
  CURRENT_PROTOCOL_VERSION,
  type DomainSnapshotMessage,
  type RawSdkFrame,
  type SessionInfoPayload,
} from "@pitcrew/protocol";
import type { RelayMessage } from "./ingest.js";
import {
  nodeTimers,
  RELEASE_GRACE_MS,
  type StrategyEngineOptions,
  type StrategyTimers,
} from "./strategy.js";

interface SessionSnapshots {
  /** Track and car of the latest session info. Null until it arrives. */
  carKey: string | null;
  /** The last layout name that was not blank. A blank says nothing. */
  layout: string | null;
  /** Null until session info arrives, and nothing is published before. */
  roster: SnapshotRoster | null;
  /** `session.num` of the roster: the only session whose cars it names. */
  rosterNum: number | null;
  /** The last pit-stall wear readings, which later frames keep. */
  tires: SnapshotTires | null;
  /** `SessionNum` of the last frame. Null before any. */
  sessionNum: number | null;
  /** The last frame's place on the sim's clock. Null when the next is new. */
  last: { tick: number; timeS: number } | null;
  /** Fresh per state, so LiveHub doesn't drop a returning session's seq 0. */
  streamId: string;
  seq: number;
  /** Pending `releaseLater` timer. Null when none is pending. */
  releaseTimer: unknown;
}

/**
 * Turns each live session's accepted frames into `domain.snapshot` messages
 * (EVA-16). The mapping is `domainSnapshot` in core; this keeps what one frame
 * doesn't carry: who is in which car, and the tyre wear last read in the stall.
 *
 * Frames of a session whose own info has not come yet publish nothing. A new
 * `SessionNum`, car, track or layout forgets the tyre readings. State outlives a
 * relay reconnect by the same grace as `StrategyEngine`. Deleting a session
 * closes its relay, so the grace covers that too. LiveHub throttles what
 * reaches viewers.
 */
export class SnapshotEngine {
  private readonly sessions = new Map<string, SessionSnapshots>();
  private readonly now: () => Date;
  private readonly releaseGraceMs: number;
  private readonly timers: StrategyTimers;
  private readonly isConnected: (sessionId: string) => boolean;
  private closed = false;

  constructor(options: StrategyEngineOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.releaseGraceMs = options.releaseGraceMs ?? RELEASE_GRACE_MS;
    this.timers = options.timers ?? nodeTimers;
    this.isConnected = options.isConnected ?? (() => false);
  }

  /** Sessions with state in memory. */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * Feeds one accepted relay message. Returns the snapshot for a new frame,
   * or null for session info, a repeated frame, and any frame before the
   * first session info.
   */
  accept(message: RelayMessage): DomainSnapshotMessage | null {
    const state = this.stateFor(message.sessionId);
    this.cancelRelease(state);
    if (message.type === "session.info") {
      onSessionInfo(state, message.payload);
      return null;
    }
    return this.onFrame(message.sessionId, state, message.payload);
  }

  /**
   * Forgets a session once the grace has passed, unless a message for it
   * arrives first or a relay connection for it is open by then.
   */
  releaseLater(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (this.closed || state === undefined || this.isConnected(sessionId)) {
      return;
    }
    this.cancelRelease(state);
    state.releaseTimer = this.timers.set(() => {
      state.releaseTimer = null;
      if (!this.isConnected(sessionId)) {
        this.sessions.delete(sessionId);
      }
    }, this.releaseGraceMs);
  }

  /** Cancels every pending grace and starts no new one, for shutdown. */
  close(): void {
    this.closed = true;
    for (const state of this.sessions.values()) {
      this.cancelRelease(state);
    }
  }

  private stateFor(sessionId: string): SessionSnapshots {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        carKey: null,
        layout: null,
        roster: null,
        rosterNum: null,
        tires: null,
        sessionNum: null,
        last: null,
        streamId: `snapshot-${randomUUID()}`,
        seq: 0,
        releaseTimer: null,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private cancelRelease(state: SessionSnapshots): void {
    if (state.releaseTimer !== null) {
      this.timers.clear(state.releaseTimer);
      state.releaseTimer = null;
    }
  }

  private onFrame(
    sessionId: string,
    state: SessionSnapshots,
    frame: RawSdkFrame,
  ): DomainSnapshotMessage | null {
    const { last } = state;
    if (state.sessionNum !== frame.SessionNum) {
      state.tires = null;
      state.sessionNum = frame.SessionNum;
    } else if (
      last !== null &&
      last.tick === frame.SessionTick &&
      last.timeS === frame.SessionTime
    ) {
      return null;
    }
    state.last = { tick: frame.SessionTick, timeS: frame.SessionTime };
    state.tires = nextSnapshotTires(state.tires, frame);
    // After a session change the frames can come before their session info.
    // The last roster would put one driver's name, and their consent, on
    // whoever has the slot now.
    if (state.roster === null || state.rosterNum !== frame.SessionNum) {
      return null;
    }
    const message: DomainSnapshotMessage = {
      version: CURRENT_PROTOCOL_VERSION,
      type: "domain.snapshot",
      streamId: state.streamId,
      sessionId,
      seq: state.seq,
      sentAt: this.now().toISOString(),
      payload: domainSnapshot(frame, state.roster, state.tires),
    };
    state.seq += 1;
    return message;
  }
}

function onSessionInfo(
  state: SessionSnapshots,
  { track, player, ...info }: SessionInfoPayload,
): void {
  const carKey = JSON.stringify([
    track.id,
    player.carIdx,
    player.carScreenName,
  ]);
  const layout = track.configName.trim() === "" ? null : track.configName;
  if (
    (state.carKey !== null && state.carKey !== carKey) ||
    (state.layout !== null && layout !== null && state.layout !== layout)
  ) {
    state.tires = null;
    state.layout = null;
  }
  state.carKey = carKey;
  state.layout = layout ?? state.layout;
  state.roster = snapshotRoster({ player, drivers: info.drivers });
  state.rosterNum = info.session.num;
  // The next frame is worth sending even when the sim is paused: the names on
  // screen may no longer have consent.
  state.last = null;
}
