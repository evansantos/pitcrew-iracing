import { randomUUID } from "node:crypto";
import {
  initialOutlineState,
  isSameTrackLength,
  type OutlineState,
  stepOutline,
  TRACK_OUTLINE_VERSION,
} from "@pitcrew/core";
import {
  CURRENT_PROTOCOL_VERSION,
  type RawSdkFrame,
  type SessionInfoPayload,
  type TrackOutlineMessage,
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
} from "./strategy.js";

/**
 * A relay silent for longer may be at another event when it speaks again. The
 * sim takes longer than this to load one, and sends frames all the time while
 * it runs, in the garage too.
 */
export const VISIT_GAP_MS = 10_000;

type Track = Pick<
  SessionInfoPayload["track"],
  "id" | "configName" | "lengthMeters"
>;
type Points = [number, number][];

interface SessionOutline {
  ownerUserId: string;
  /** Null until session info arrives. `configName` is "" while unknown. */
  track: Track | null;
  /** `session.num` of the last session info: whose frames are on `track`. */
  trackNum: number | null;
  /** Whether the last session info left the layout's name blank. */
  nameIsBlank: boolean;
  /**
   * Whether every frame since the last session info is from one visit to one
   * event. Only then can a blank name be the layout that was known before.
   */
  sameVisit: boolean;
  /**
   * Whether the layout's name came after the outline, and no frame since has
   * shown that it is the same visit. The name can be the next event's.
   */
  nameUnproven: boolean;
  last: { atMs: number; sessionNum: number; timeS: number } | null;
  /** The lap being driven. Null once the outline is known. */
  lap: OutlineState | null;
  /** The outline that was sent. */
  points: Points | null;
  streamId: string;
  seq: number;
  releaseTimer: unknown;
}

export interface OutlineEngineOptions extends StrategyEngineOptions {
  db: AppDatabase;
  log: FastifyBaseLogger;
  publish: (message: TrackOutlineMessage) => void;
}

/**
 * Gives each live session the shape of its track. A track this owner has
 * driven before comes from the database. Any other is built from their first
 * clean lap, saved, and sent. LiveHub keeps the latest for late viewers.
 *
 * iRacing leaves many layouts' names blank. A blank name says nothing about
 * which layout it is, so an outline without one is not saved and not loaded.
 * It is shown for that visit, and taken back when the visit may have ended. A
 * name that comes later is the name of the lap already driven, once the next
 * frame shows that the visit goes on.
 *
 * A database that fails costs only the saving: the outline is still built and
 * sent. State outlives a relay reconnect like `StrategyEngine`'s.
 */
export class OutlineEngine {
  private readonly sessions = new Map<string, SessionOutline>();
  private readonly now: () => Date;
  private readonly releaseGraceMs: number;
  private readonly timers: StrategyTimers;
  private readonly isConnected: (sessionId: string) => boolean;
  private closed = false;

  constructor(private readonly options: OutlineEngineOptions) {
    this.now = options.now ?? (() => new Date());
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
      state.trackNum = message.payload.session.num;
      this.onTrack(message.sessionId, state, message.payload.track);
      return;
    }
    this.followVisit(message.sessionId, state, message.payload);
    if (state.track === null || state.lap === null) {
      return;
    }
    if (state.trackNum !== message.payload.SessionNum) {
      // The next event's frames, before its session info. It may be on another
      // track, so they draw nothing, and the lap starts afresh after them.
      state.lap = initialOutlineState();
      return;
    }
    const points = stepOutline(
      state.lap,
      message.payload,
      state.track.lengthMeters,
    );
    if (points !== null) {
      this.know(
        message.sessionId,
        state,
        state.track,
        points.map(([x, y]): [number, number] => [x, y]),
      );
      void this.save(state.ownerUserId, state.track, state.points);
    }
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
        trackNum: null,
        nameIsBlank: true,
        sameVisit: true,
        nameUnproven: false,
        last: null,
        lap: null,
        points: null,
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

  /**
   * Notes when this frame may be from another event than the last one. While
   * the layout's name is blank, or came just now, nothing else tells them
   * apart.
   */
  private followVisit(
    sessionId: string,
    state: SessionOutline,
    { SessionNum: sessionNum, SessionTime: timeS }: RawSdkFrame,
  ): void {
    const { last, track, points, nameIsBlank, nameUnproven } = state;
    const atMs = this.now().getTime();
    state.last = { atMs, sessionNum, timeS };
    // Practice, qualifying and the race count up. Each has its own clock.
    const goesOn =
      last === null ||
      (atMs - last.atMs <= VISIT_GAP_MS &&
        (sessionNum > last.sessionNum ||
          (sessionNum === last.sessionNum && timeS >= last.timeS)));
    if (!goesOn) {
      state.sameVisit = false;
      if (track !== null && (nameIsBlank || nameUnproven)) {
        this.startOver(sessionId, state, {
          ...track,
          configName: nameIsBlank ? "" : track.configName,
        });
      }
      return;
    }
    if (
      nameUnproven &&
      sessionNum === state.trackNum &&
      track !== null &&
      points !== null
    ) {
      state.nameUnproven = false;
      this.know(sessionId, state, track, points);
      void this.save(state.ownerUserId, track, points);
    }
  }

  private onTrack(
    sessionId: string,
    state: SessionOutline,
    info: SessionInfoPayload["track"],
  ): void {
    const { track, sameVisit } = state;
    const { id, lengthMeters } = info;
    const configName = info.configName.trim();
    const next = { id, configName, lengthMeters };
    state.nameIsBlank = configName === "";
    state.sameVisit = true;
    const sameTrack =
      track !== null &&
      track.id === id &&
      isSameTrackLength(track.lengthMeters, lengthMeters) &&
      (configName === "" || track.configName === ""
        ? sameVisit
        : track.configName === configName);
    if (!sameTrack) {
      this.startOver(sessionId, state, next);
      return;
    }
    if (configName === "") {
      return;
    }
    if (track.configName === "") {
      // The name of the layout this visit has been on all along, unless the
      // next frame shows another visit.
      state.track = next;
      state.nameUnproven = state.points !== null;
    }
    if (state.points === null) {
      // Also looks again after a failure, or for a lap from another relay.
      void this.load(sessionId, state, state.track ?? next);
    }
  }

  /** Waits for a new outline, of a track this session was not on before. */
  private startOver(
    sessionId: string,
    state: SessionOutline,
    track: Track,
  ): void {
    state.track = track;
    state.lap = initialOutlineState();
    state.points = null;
    state.nameUnproven = false;
    // Viewers may hold an older outline, even one from before this state.
    this.publish(sessionId, state, track, null);
    void this.load(sessionId, state, track);
  }

  private async load(
    sessionId: string,
    state: SessionOutline,
    track: Track,
  ): Promise<void> {
    if (track.configName === "") {
      return;
    }
    let points: Points;
    try {
      const saved = await findTrackOutline(this.options.db, {
        ownerUserId: state.ownerUserId,
        trackId: track.id,
        configName: track.configName,
      });
      if (
        saved === null ||
        saved.version !== TRACK_OUTLINE_VERSION ||
        !isSameTrackLength(saved.lengthMeters, track.lengthMeters)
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
      state.points === null &&
      this.sessions.get(sessionId) === state
    ) {
      this.know(sessionId, state, track, points);
    }
  }

  private async save(
    ownerUserId: string,
    track: Track,
    points: Points | null,
  ): Promise<void> {
    if (track.configName === "" || points === null) {
      return;
    }
    try {
      await saveTrackOutline(
        this.options.db,
        { ownerUserId, trackId: track.id, configName: track.configName },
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

  private know(
    sessionId: string,
    state: SessionOutline,
    track: Track,
    points: Points,
  ): void {
    state.lap = null;
    state.points = points;
    this.publish(sessionId, state, track, points);
  }

  private publish(
    sessionId: string,
    state: SessionOutline,
    track: Track,
    points: Points | null,
  ): void {
    if (this.closed) {
      return;
    }
    this.options.publish({
      version: CURRENT_PROTOCOL_VERSION,
      type: "track.outline",
      streamId: state.streamId,
      sessionId,
      seq: state.seq,
      sentAt: this.now().toISOString(),
      payload: {
        trackId: track.id,
        configName: track.configName,
        lengthMeters: track.lengthMeters,
        points,
      },
    });
    state.seq += 1;
  }
}
