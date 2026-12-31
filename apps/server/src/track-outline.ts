import { randomUUID } from "node:crypto";
import {
  initialOutlineState,
  type OutlineState,
  stepOutline,
  TRACK_OUTLINE_VERSION,
} from "@pitcrew/core";
import {
  CURRENT_PROTOCOL_VERSION,
  type SessionInfoPayload,
  type TrackOutlineMessage,
  type TrackOutlinePayload,
  trackOutlinePointsSchema,
} from "@pitcrew/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { AppDatabase } from "./db/client.js";
import { findTrackOutline, saveTrackOutline } from "./db/records.js";
import type { RelayMessage } from "./ingest.js";
import {
  nodeTimers,
  RELEASE_GRACE_MS,
  type StrategyEngineOptions,
  type StrategyTimers,
  trackChanged,
} from "./strategy.js";

/** A saved outline of a track whose length has since changed is not used. */
const SAME_LENGTH = 0.01;

interface SessionOutline {
  ownerUserId: string;
  /** Null until session info arrives. */
  track: { id: number; configName: string; lengthMeters: number } | null;
  /** The lap being driven. Null once the outline is known. */
  lap: OutlineState | null;
  streamId: string;
  seq: number;
  releaseTimer: unknown;
}

export interface OutlineEngineOptions
  extends Omit<StrategyEngineOptions, "now"> {
  db: AppDatabase;
  log: FastifyBaseLogger;
  publish: (message: TrackOutlineMessage) => void;
}

/**
 * Gives each live session the shape of its track. A track this owner has
 * driven before comes from the database. Any other is built from their first
 * clean lap, saved, and sent. LiveHub keeps the latest for late viewers.
 *
 * A database that fails costs only the saving: the outline is still built and
 * sent. State outlives a relay reconnect like `StrategyEngine`'s.
 */
export class OutlineEngine {
  private readonly sessions = new Map<string, SessionOutline>();
  private readonly releaseGraceMs: number;
  private readonly timers: StrategyTimers;
  private readonly isConnected: (sessionId: string) => boolean;
  private closed = false;

  constructor(private readonly options: OutlineEngineOptions) {
    this.releaseGraceMs = options.releaseGraceMs ?? RELEASE_GRACE_MS;
    this.timers = options.timers ?? nodeTimers;
    this.isConnected = options.isConnected ?? (() => false);
  }

  /** Sessions with state in memory. */
  get size(): number {
    return this.sessions.size;
  }

  accept(ownerUserId: string, message: RelayMessage): void {
    const state = this.stateFor(ownerUserId, message.sessionId);
    this.cancelRelease(state);
    if (message.type === "session.info") {
      this.onTrack(message.sessionId, state, message.payload.track);
      return;
    }
    if (state.track === null || state.lap === null) {
      return;
    }
    const points = stepOutline(
      state.lap,
      message.payload,
      state.track.lengthMeters,
    );
    if (points === null) {
      return;
    }
    const outline = points.map(([x, y]): [number, number] => [x, y]);
    this.publish(message.sessionId, state, state.track, outline);
    void this.save(state.ownerUserId, state.track, outline);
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

  /** Cancels every pending grace and publishes nothing more, for shutdown. */
  close(): void {
    this.closed = true;
    for (const state of this.sessions.values()) {
      this.cancelRelease(state);
    }
  }

  private stateFor(ownerUserId: string, sessionId: string): SessionOutline {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        ownerUserId,
        track: null,
        lap: null,
        streamId: `outline-${randomUUID()}`,
        seq: 0,
        releaseTimer: null,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private cancelRelease(state: SessionOutline): void {
    if (state.releaseTimer !== null) {
      this.timers.clear(state.releaseTimer);
      state.releaseTimer = null;
    }
  }

  private onTrack(
    sessionId: string,
    state: SessionOutline,
    { id, configName, lengthMeters }: SessionInfoPayload["track"],
  ): void {
    const { track } = state;
    const next = { id, configName, lengthMeters };
    const changed = trackChanged(track, next);
    if (track !== null && !changed) {
      // The same track. A layout name that was blank may be known now.
      if (configName.trim() === "" || track.configName === configName) {
        return;
      }
    }
    state.track = next;
    if (track === null || changed) {
      state.lap = initialOutlineState();
    }
    if (state.lap !== null) {
      void this.load(sessionId, state, next);
    }
  }

  private async load(
    sessionId: string,
    state: SessionOutline,
    track: NonNullable<SessionOutline["track"]>,
  ): Promise<void> {
    let points: [number, number][];
    try {
      const saved = await findTrackOutline(this.options.db, {
        ownerUserId: state.ownerUserId,
        trackId: track.id,
        configName: track.configName.trim(),
      });
      if (
        saved === null ||
        saved.version !== TRACK_OUTLINE_VERSION ||
        Math.abs(saved.lengthMeters / track.lengthMeters - 1) > SAME_LENGTH
      ) {
        return;
      }
      points = trackOutlinePointsSchema.parse(saved.points);
    } catch (error) {
      this.options.log.warn(
        { err: error, sessionId },
        "track outline not loaded",
      );
      return;
    }
    // While the database answered, the track may have changed, a lap may have
    // finished, or the session may be gone.
    if (
      state.track === track &&
      state.lap !== null &&
      this.sessions.get(sessionId) === state
    ) {
      this.publish(sessionId, state, track, points);
    }
  }

  private async save(
    ownerUserId: string,
    track: NonNullable<SessionOutline["track"]>,
    points: [number, number][],
  ): Promise<void> {
    try {
      await saveTrackOutline(
        this.options.db,
        { ownerUserId, trackId: track.id, configName: track.configName.trim() },
        {
          lengthMeters: track.lengthMeters,
          version: TRACK_OUTLINE_VERSION,
          points,
        },
      );
    } catch (error) {
      this.options.log.warn(
        { err: error, trackId: track.id },
        "track outline not saved",
      );
    }
  }

  private publish(
    sessionId: string,
    state: SessionOutline,
    track: NonNullable<SessionOutline["track"]>,
    points: TrackOutlinePayload["points"],
  ): void {
    state.lap = null;
    if (this.closed) {
      return;
    }
    this.options.publish({
      version: CURRENT_PROTOCOL_VERSION,
      type: "track.outline",
      streamId: state.streamId,
      sessionId,
      seq: state.seq,
      sentAt: new Date().toISOString(),
      payload: { trackId: track.id, configName: track.configName, points },
    });
    state.seq += 1;
  }
}
