import { randomBytes } from "node:crypto";
import {
  CURRENT_PROTOCOL_VERSION,
  type DomainSnapshotMessage,
  type IncidentEventMessage,
  type LapEventMessage,
  type PitEventMessage,
  type SessionInfoMessage,
  type SessionViewersMessage,
  type StrategyMessage,
  type TrackOutlineMessage,
} from "@pitcrew/protocol";
import type { FastifyBaseLogger } from "fastify";
import { iracingSessionKey } from "./recording.js";

/** Messages the server fans out to web viewers of a live session. */
export type LiveMessage =
  | SessionInfoMessage
  | DomainSnapshotMessage
  | StrategyMessage
  | TrackOutlineMessage
  | PitEventMessage
  | IncidentEventMessage
  | LapEventMessage
  | SessionViewersMessage;

type LatestType =
  | "session.info"
  | "track.outline"
  | "domain.snapshot"
  | "strategy.recommendation";

/**
 * Types where only the newest value matters. The hub keeps the latest of each
 * per session and replays them, in this order, to a viewer that (re)connects.
 */
const LATEST_TYPES: readonly LatestType[] = [
  "session.info",
  "track.outline",
  "domain.snapshot",
  "strategy.recommendation",
];

/** Latest-wins types that are sent at most `sendHz` times a second. */
const THROTTLED_TYPES: ReadonlySet<string> = new Set([
  "domain.snapshot",
  "strategy.recommendation",
]);

/** UI update rate from ADR 0001. */
export const LIVE_SEND_HZ_RANGE = { min: 10, max: 20 } as const;

export interface LiveLimits {
  /** Snapshot and strategy sends per second per session, within LIVE_SEND_HZ_RANGE. */
  sendHz: number;
  /** Owner tabs per session. Spectators are capped per link and per owner. */
  maxViewersPerSession: number;
  /** Spectators across all of one owner's share links. */
  maxSpectatorsPerOwner: number;
  /** Above this, a viewer skips snapshots and strategy until it drains. */
  softBufferedBytes: number;
  /** Above this, a viewer is too slow to keep and is closed. */
  hardBufferedBytes: number;
  /** A session with no viewers and no messages for this long is forgotten. */
  idleSessionMs: number;
}

export const DEFAULT_LIVE_LIMITS: LiveLimits = {
  sendHz: 15,
  maxViewersPerSession: 8,
  maxSpectatorsPerOwner: 50,
  softBufferedBytes: 256 * 1024,
  hardBufferedBytes: 4 * 1024 * 1024,
  idleSessionMs: 15 * 60_000,
};

export const LIVE_CLOSE = {
  goingAway: 1001,
  tryAgainLater: 1013,
  sessionEnded: 4004,
  shareRevoked: 4005,
  shareExpired: 4006,
} as const;

/** The stream a viewer's messages arrive on. `seq` counts from 0 per connection. */
export const LIVE_STREAM_ID = "live";

const OPEN = 1;

/** The parts of a `ws` WebSocket the hub uses, so tests can pass a fake. */
export interface LiveSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "close", listener: () => void): unknown;
}

/** A spectator's share link, as checked when their ticket was issued. */
export interface ShareGrant {
  id: string;
  maxViewers: number;
  /** When the link stops working, in milliseconds since the epoch. */
  expiresAt: number;
}

export interface LiveGrant {
  /** The session owner's user id. Spectators have no account, so it is the owner's for them too. */
  userId: string;
  sessionId: string;
  /** Set when the viewer is a spectator who joined through a share link. */
  shareLink?: ShareGrant;
}

export interface LiveMetrics {
  sessions: number;
  viewers: number;
  published: number;
  delivered: number;
  duplicatesDropped: number;
  skippedSlow: number;
  closedSlow: number;
  refusedViewers: number;
}

interface Viewer {
  socket: LiveSocket;
  userId: string;
  /** The room the viewer is in: the session id the relay streams under. */
  sessionId: string;
  /** The session the viewer opened. Their messages carry this id throughout. */
  viewedSessionId: string;
  /**
   * The session the viewer follows now. It starts as the one they opened, and
   * moves with their share link, or with the relay for the owner's own page.
   */
  followedSessionId: string;
  /** The share link a spectator joined through, or null for the owner. */
  shareLinkId: string | null;
  seq: number;
  /** The last latest-wins message sent, per type, so none is sent twice. */
  delivered: Map<LatestType, LiveMessage>;
}

/** The event a frame's message is about, as far as the stream shows it. */
interface EventTag {
  /** `SessionNum` of the frame. Null when it was not given. */
  sessionNum: number | null;
  /** `SessionState.event` when it was published. */
  event: number;
}

interface SessionState {
  latest: Map<LatestType, LiveMessage>;
  /** Of the latest snapshot and strategy. */
  tags: Map<LatestType, EventTag>;
  /** Goes up with each session.info about another event than the last. */
  event: number;
  /** Highest source seq seen per source stream, to drop repeats. */
  sourceSeq: Map<string, number>;
  lastSentAt: Map<LatestType, number>;
  timers: Map<LatestType, ReturnType<typeof setTimeout>>;
  viewers: Set<Viewer>;
  /**
   * Whether the relay may have gone on to an event that the spectators here
   * were not invited to. They get nothing until that is known.
   */
  spectatorsHeld: boolean;
  touchedAt: number;
}

interface LinkState {
  userId: string;
  viewers: Set<Viewer>;
  /** Closes the link's spectators when it expires. */
  expiry: ReturnType<typeof setTimeout>;
}

const PRUNE_EVERY_MS = 60_000;

/**
 * Fans one session's live messages out to the web clients watching it.
 *
 * Ownership is checked before `attach`, so the hub only ever sends a viewer
 * the session it was attached to. Snapshots and strategy are latest-wins and
 * throttled to `sendHz`; a (re)connecting viewer gets the latest of each at
 * once. Events go out once, in order, as they arrive. A message whose source
 * stream and seq were already published is dropped, so nothing is sent twice.
 *
 * Every message keeps its source `sentAt`, carries the id of the session the
 * viewer opened, and is re-stamped onto the viewer's own `live` stream with
 * its own `seq`.
 *
 * State is in memory, so it covers one server process. Fan-out across
 * instances waits on EVA-7's hosting choice.
 */
export class LiveHub {
  readonly limits: LiveLimits;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionState>();
  private readonly links = new Map<string, LinkState>();
  /** What each relay session records into, the newest mapping last. */
  private readonly recordings = new Map<
    string,
    { recordingId: string; key: string }
  >();
  /**
   * Whether a relay is streaming this session now. Its session is kept while
   * it is, because the relay sends session info only when it changes.
   */
  isRelayConnected: (relaySessionId: string) => boolean = () => false;
  private prunedAt: number;
  private readonly counts: Omit<LiveMetrics, "sessions" | "viewers"> = {
    published: 0,
    delivered: 0,
    duplicatesDropped: 0,
    skippedSlow: 0,
    closedSlow: 0,
    refusedViewers: 0,
  };

  constructor(
    limits: LiveLimits = DEFAULT_LIVE_LIMITS,
    now: () => number = Date.now,
  ) {
    if (
      !Number.isFinite(limits.sendHz) ||
      limits.sendHz < LIVE_SEND_HZ_RANGE.min ||
      limits.sendHz > LIVE_SEND_HZ_RANGE.max
    ) {
      throw new RangeError(
        `sendHz must be between ${LIVE_SEND_HZ_RANGE.min} and ${LIVE_SEND_HZ_RANGE.max}`,
      );
    }
    this.limits = limits;
    this.intervalMs = 1000 / limits.sendHz;
    this.now = now;
    this.prunedAt = now();
  }

  metrics(): LiveMetrics {
    let viewers = 0;
    for (const state of this.sessions.values()) {
      viewers += state.viewers.size;
    }
    return { sessions: this.sessions.size, viewers, ...this.counts };
  }

  /**
   * Says that the relay streaming as `relaySessionId` now records into
   * `recordingId`, for the event `key`. Viewers who opened that recording
   * then watch that relay, including any who were there before it. Returns
   * what the relay recorded before, or null when that is not known.
   *
   * The owner's page follows its relay. A spectator was invited to an event,
   * so they go on into the next one only once their link has been moved there
   * in the database, and until then they leave the relay's room
   * (`followShareLinks`). When the same event starts over, no link moves, and
   * what they were invited to has ended.
   */
  follow(
    relaySessionId: string,
    recordingId: string,
    key: string,
  ): { recordingId: string; key: string } | null {
    const previous = this.recordings.get(relaySessionId) ?? null;
    // Deleted first, so the newest mapping is always the last entry.
    this.recordings.delete(relaySessionId);
    this.recordings.set(relaySessionId, { recordingId, key });
    const state = this.stateFor(relaySessionId, this.now());
    const startsOver = previous !== null && previous.key === key;
    // The owner's page stays with the relay it shows, so it is still with the
    // race when another relay takes that over.
    const left = [relaySessionId, previous?.recordingId];
    for (const viewer of [...state.viewers]) {
      if (
        viewer.followedSessionId === recordingId ||
        !left.includes(viewer.followedSessionId) ||
        this.recordedByOther(viewer.followedSessionId, relaySessionId)
      ) {
        continue;
      }
      if (viewer.shareLinkId === null) {
        viewer.followedSessionId = recordingId;
      } else if (startsOver) {
        this.drop(viewer);
        viewer.socket.close(LIVE_CLOSE.sessionEnded, "session_ended");
      }
    }
    this.reroute();
    return previous;
  }

  /**
   * Holds back everything from a relay's spectators, or lets it through again
   * and brings them up to date. The owner's page is not held.
   */
  holdSpectators(relaySessionId: string, hold: boolean): void {
    const state = this.stateFor(relaySessionId, this.now());
    if (state.spectatorsHeld === hold) {
      return;
    }
    state.spectatorsHeld = hold;
    if (!hold) {
      for (const viewer of state.viewers) {
        if (viewer.shareLinkId !== null) {
          this.replayLatest(state, viewer);
        }
      }
    }
  }

  /** Moves the spectators of share links that now point at another session. */
  followShareLinks(shareLinkIds: readonly string[], sessionId: string): void {
    for (const id of shareLinkIds) {
      for (const viewer of this.links.get(id)?.viewers ?? []) {
        viewer.followedSessionId = sessionId;
      }
    }
    this.reroute();
  }

  /**
   * A relay connection closed. Viewers of its recording go to another relay
   * that still streams into it. Otherwise they stay and keep its last values.
   */
  relayClosed(): void {
    this.reroute();
  }

  /** Whether a connected relay other than this one records into a session. */
  recordedByOther(recordingId: string, relaySessionId: string): boolean {
    return [...this.recordings].some(
      ([relay, fed]) =>
        relay !== relaySessionId &&
        fed.recordingId === recordingId &&
        this.isRelayConnected(relay),
    );
  }

  /**
   * Says that a new relay connection streams this session. Its streams may
   * start again at seq 0, which must not read as repeats of the last ones.
   */
  relayAttached(relaySessionId: string): void {
    this.sessions.get(relaySessionId)?.sourceSeq.clear();
    this.reroute();
  }

  /** The session a relay session records into now. Itself when it has not moved. */
  recordingFor(relaySessionId: string): string {
    return this.recordings.get(relaySessionId)?.recordingId ?? relaySessionId;
  }

  /**
   * The relay session a viewer of `sessionId` watches: a connected relay that
   * records into it, its own one first. Then the session's own relay, for the
   * owner's page opened in practice whose relay moved on to the race. Then the
   * last relay that recorded it, for its latest values.
   *
   * A relay session starts out with the id of its first recording. That is no
   * invitation to what the relay records later, so a spectator gets the
   * relay's stream only while it records what they follow.
   */
  private roomFor(sessionId: string, isSpectator: boolean): string {
    let last: string | null = null;
    let connected: string | null = null;
    for (const [relay, fed] of this.recordings) {
      if (fed.recordingId !== sessionId) {
        continue;
      }
      last = relay;
      if (connected !== sessionId && this.isRelayConnected(relay)) {
        connected = relay;
      }
    }
    if (connected !== null) {
      return connected;
    }
    const movedOn = this.recordingFor(sessionId) !== sessionId;
    if (isSpectator && movedOn) {
      return last ?? `${sessionId}#left`;
    }
    return this.isRelayConnected(sessionId) ? sessionId : (last ?? sessionId);
  }

  /** Moves viewers whose session is now streamed by another relay. */
  private reroute(): void {
    const changed = new Set<string>();
    for (const [room, state] of [...this.sessions]) {
      for (const viewer of [...state.viewers]) {
        const next = this.roomFor(
          viewer.followedSessionId,
          viewer.shareLinkId !== null,
        );
        if (next === room) {
          continue;
        }
        state.viewers.delete(viewer);
        const target = this.stateFor(next, this.now());
        viewer.sessionId = next;
        viewer.delivered.clear();
        target.viewers.add(viewer);
        this.replayLatest(target, viewer);
        changed.add(room).add(next);
      }
    }
    for (const room of changed) {
      const state = this.sessions.get(room);
      if (state !== undefined) {
        this.notifyOwners(room, state);
      }
    }
  }

  private replayLatest(state: SessionState, viewer: Viewer): void {
    for (const type of LATEST_TYPES) {
      const latest = state.latest.get(type);
      if (latest !== undefined) {
        this.deliver(viewer, latest, type);
      }
    }
  }

  /** How many viewers, owner tabs and spectators, are watching a session right now. */
  viewerCount(sessionId: string): number {
    return this.sessions.get(this.roomFor(sessionId, false))?.viewers.size ?? 0;
  }

  /** How many spectators are watching through one share link right now. */
  shareLinkViewerCount(shareLinkId: string): number {
    return this.links.get(shareLinkId)?.viewers.size ?? 0;
  }

  /**
   * Publishes a message to its session's viewers. Returns false when the
   * message was already published, or is older than one already published
   * on the same source stream. `sessionNum` is the `SessionNum` of the frame
   * it was made from.
   */
  publish(message: LiveMessage, sessionNum: number | null = null): boolean {
    const now = this.now();
    this.maybePrune(now);
    const state = this.stateFor(message.sessionId, now);

    const lastSeq = state.sourceSeq.get(message.streamId);
    if (lastSeq !== undefined && message.seq <= lastSeq) {
      this.counts.duplicatesDropped += 1;
      return false;
    }
    state.sourceSeq.set(message.streamId, message.seq);
    this.counts.published += 1;

    if (!isLatestType(message.type)) {
      for (const viewer of state.viewers) {
        this.deliver(viewer, message, null);
      }
      return true;
    }

    if (message.type === "session.info") {
      const before = state.latest.get("session.info");
      if (
        before?.type === "session.info" &&
        iracingSessionKey(before.payload) !== iracingSessionKey(message.payload)
      ) {
        state.event += 1;
      }
    } else if (message.type !== "track.outline") {
      // An outline names its own track, and is sent once for all its events.
      state.tags.set(message.type, { sessionNum, event: state.event });
    }
    state.latest.set(message.type, message);
    if (message.type === "session.info") {
      redactWithdrawnNames(state, message);
    }
    if (THROTTLED_TYPES.has(message.type)) {
      this.schedule(state, message.type, now);
    } else {
      this.flush(state, message.type, now);
    }
    return true;
  }

  /**
   * Adds a viewer whose access to the session was already checked, and sends
   * it the session's latest info, snapshot and strategy. Returns false, after
   * closing the socket, when a cap is reached or the share link has expired.
   *
   * The owner's tabs also get `session.viewers` with the spectator counts
   * whenever a spectator joins or leaves, and on connect while any watch. No
   * message means nobody is spectating. Spectators never get it.
   */
  attach(
    socket: LiveSocket,
    grant: LiveGrant,
    log: FastifyBaseLogger,
  ): boolean {
    const now = this.now();
    this.maybePrune(now);
    const share = grant.shareLink ?? null;
    if (share !== null && share.expiresAt <= now) {
      socket.close(LIVE_CLOSE.shareExpired, "share_expired");
      return false;
    }
    const room = this.roomFor(grant.sessionId, share !== null);
    const state = this.stateFor(room, now);
    if (!this.hasRoom(state, grant, share)) {
      this.counts.refusedViewers += 1;
      socket.close(LIVE_CLOSE.tryAgainLater, "too_many_viewers");
      return false;
    }

    const viewer: Viewer = {
      socket,
      userId: grant.userId,
      sessionId: room,
      viewedSessionId: grant.sessionId,
      followedSessionId: grant.sessionId,
      shareLinkId: share?.id ?? null,
      seq: 0,
      delivered: new Map(),
    };
    state.viewers.add(viewer);
    if (share !== null) {
      this.linkFor(share, grant.userId, now).viewers.add(viewer);
    }
    const role = share === null ? "owner" : "spectator";
    log.info({ sessionId: grant.sessionId, role }, "live viewer connected");

    socket.on("close", () => {
      if (this.drop(viewer)) {
        log.info(
          { sessionId: grant.sessionId, role },
          "live viewer disconnected",
        );
      }
    });

    this.replayLatest(state, viewer);
    if (share === null) {
      const watching = this.viewersMessage(room, state);
      if (watching.payload.spectators > 0) {
        this.deliver(viewer, watching, null);
      }
    } else {
      this.notifyOwners(room, state);
    }
    return true;
  }

  /** Closes the spectators of a revoked share link. */
  disconnectShareLink(shareLinkId: string): void {
    this.closeLink(shareLinkId, LIVE_CLOSE.shareRevoked, "share_revoked");
  }

  /** Closes a deleted session's viewers and forgets it. */
  endSession(sessionId: string): void {
    for (const state of [...this.sessions.values()]) {
      for (const viewer of [...state.viewers]) {
        // A spectator's access is their link, which can have moved on from the
        // session they first opened. The owner's page is that session's page.
        const opened =
          viewer.shareLinkId === null && viewer.viewedSessionId === sessionId;
        if (opened || viewer.followedSessionId === sessionId) {
          this.drop(viewer);
          viewer.socket.close(LIVE_CLOSE.sessionEnded, "session_ended");
        }
      }
    }
    for (const [relay, fed] of this.recordings) {
      if (fed.recordingId === sessionId) {
        this.recordings.delete(relay);
      }
    }
    const state = this.sessions.get(sessionId);
    // Its relay may already stream on into a new recording.
    if (state === undefined || this.isRelayConnected(sessionId)) {
      return;
    }
    if (state.viewers.size === 0) {
      for (const timer of state.timers.values()) {
        clearTimeout(timer);
      }
      this.sessions.delete(sessionId);
    }
  }

  /** Closes every viewer and drops all state, for shutdown. */
  closeAll(): void {
    for (const state of this.sessions.values()) {
      for (const timer of state.timers.values()) {
        clearTimeout(timer);
      }
      for (const viewer of state.viewers) {
        viewer.socket.close(LIVE_CLOSE.goingAway, "server shutting down");
      }
    }
    for (const link of this.links.values()) {
      clearTimeout(link.expiry);
    }
    this.links.clear();
    this.recordings.clear();
    this.sessions.clear();
  }

  private hasRoom(
    state: SessionState,
    grant: LiveGrant,
    share: ShareGrant | null,
  ): boolean {
    if (share === null) {
      let owners = 0;
      for (const viewer of state.viewers) {
        if (viewer.shareLinkId === null) {
          owners += 1;
        }
      }
      return owners < this.limits.maxViewersPerSession;
    }
    if (this.shareLinkViewerCount(share.id) >= share.maxViewers) {
      return false;
    }
    let ownerSpectators = 0;
    for (const link of this.links.values()) {
      if (link.userId === grant.userId) {
        ownerSpectators += link.viewers.size;
      }
    }
    return ownerSpectators < this.limits.maxSpectatorsPerOwner;
  }

  private linkFor(share: ShareGrant, userId: string, now: number): LinkState {
    let link = this.links.get(share.id);
    if (link === undefined) {
      const expiry = setTimeout(
        () =>
          this.closeLink(share.id, LIVE_CLOSE.shareExpired, "share_expired"),
        Math.max(0, share.expiresAt - now),
      );
      expiry.unref?.();
      link = { userId, viewers: new Set(), expiry };
      this.links.set(share.id, link);
    }
    return link;
  }

  private closeLink(shareLinkId: string, code: number, reason: string): void {
    const link = this.links.get(shareLinkId);
    if (link === undefined) {
      return;
    }
    for (const viewer of [...link.viewers]) {
      this.drop(viewer);
      viewer.socket.close(code, reason);
    }
  }

  /**
   * Forgets a viewer, once. The hub drops a viewer as soon as it closes it,
   * rather than waiting for the close handshake, so it stops counting at once.
   */
  private drop(viewer: Viewer): boolean {
    const state = this.sessions.get(viewer.sessionId);
    if (state === undefined || !state.viewers.delete(viewer)) {
      return false;
    }
    state.touchedAt = this.now();
    if (viewer.shareLinkId !== null) {
      const link = this.links.get(viewer.shareLinkId);
      link?.viewers.delete(viewer);
      if (link !== undefined && link.viewers.size === 0) {
        clearTimeout(link.expiry);
        this.links.delete(viewer.shareLinkId);
      }
      this.notifyOwners(viewer.sessionId, state);
    }
    return true;
  }

  private viewersMessage(
    sessionId: string,
    state: SessionState,
  ): SessionViewersMessage {
    const perLink = new Map<string, number>();
    let spectators = 0;
    for (const viewer of state.viewers) {
      if (viewer.shareLinkId !== null) {
        spectators += 1;
        perLink.set(
          viewer.shareLinkId,
          (perLink.get(viewer.shareLinkId) ?? 0) + 1,
        );
      }
    }
    return {
      version: CURRENT_PROTOCOL_VERSION,
      type: "session.viewers",
      streamId: LIVE_STREAM_ID,
      sessionId,
      seq: 0,
      sentAt: new Date(this.now()).toISOString(),
      payload: {
        spectators,
        links: [...perLink].map(([shareLinkId, viewers]) => ({
          shareLinkId,
          viewers,
        })),
      },
    };
  }

  private notifyOwners(sessionId: string, state: SessionState): void {
    const message = this.viewersMessage(sessionId, state);
    for (const viewer of state.viewers) {
      if (viewer.shareLinkId === null) {
        this.deliver(viewer, message, null);
      }
    }
  }

  private stateFor(sessionId: string, now: number): SessionState {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        latest: new Map(),
        tags: new Map(),
        event: 0,
        sourceSeq: new Map(),
        lastSentAt: new Map(),
        timers: new Map(),
        viewers: new Set(),
        spectatorsHeld: false,
        touchedAt: now,
      };
      this.sessions.set(sessionId, state);
    }
    state.touchedAt = now;
    return state;
  }

  /** Sends the latest of a throttled type now, or once its interval has passed. */
  private schedule(state: SessionState, type: LatestType, now: number): void {
    if (state.timers.has(type)) {
      // The pending send picks up this newer message.
      return;
    }
    const lastSentAt = state.lastSentAt.get(type);
    const wait =
      lastSentAt === undefined ? 0 : lastSentAt + this.intervalMs - now;
    if (wait <= 0) {
      this.flush(state, type, now);
      return;
    }
    const timer = setTimeout(() => {
      state.timers.delete(type);
      this.flush(state, type, this.now());
    }, wait);
    timer.unref?.();
    state.timers.set(type, timer);
  }

  private flush(state: SessionState, type: LatestType, now: number): void {
    const latest = state.latest.get(type);
    if (latest === undefined) {
      return;
    }
    state.lastSentAt.set(type, now);
    for (const viewer of state.viewers) {
      this.deliver(viewer, latest, type);
    }
  }

  /**
   * Whether the latest snapshot or strategy is about another event than the
   * latest session.info. The frames of the next event can come first, and its
   * info can come while the last values are still those of the old one. Their
   * owner sees them. A spectator waits for values that fit.
   */
  private isOfAnotherEvent(viewer: Viewer, type: LatestType): boolean {
    const state = this.sessions.get(viewer.sessionId);
    const tag = state?.tags.get(type);
    const info = state?.latest.get("session.info");
    if (state === undefined || tag === undefined) {
      return false;
    }
    return (
      tag.event !== state.event ||
      (tag.sessionNum !== null &&
        info?.type === "session.info" &&
        info.payload.session.num !== tag.sessionNum)
    );
  }

  private deliver(
    viewer: Viewer,
    message: LiveMessage,
    latestType: LatestType | null,
  ): void {
    const socket = viewer.socket;
    if (
      socket.readyState !== OPEN ||
      (viewer.shareLinkId !== null &&
        this.sessions.get(viewer.sessionId)?.spectatorsHeld === true)
    ) {
      return;
    }
    if (socket.bufferedAmount > this.limits.hardBufferedBytes) {
      this.counts.closedSlow += 1;
      this.drop(viewer);
      socket.close(LIVE_CLOSE.tryAgainLater, "slow_consumer");
      return;
    }
    if (latestType !== null) {
      if (
        viewer.delivered.get(latestType) === message ||
        (viewer.shareLinkId !== null &&
          this.isOfAnotherEvent(viewer, latestType))
      ) {
        return;
      }
      if (
        THROTTLED_TYPES.has(latestType) &&
        socket.bufferedAmount > this.limits.softBufferedBytes
      ) {
        // A newer one will follow. Events and session info, which may not
        // change again, are never skipped.
        this.counts.skippedSlow += 1;
        return;
      }
      viewer.delivered.set(latestType, message);
    }
    const stamped = {
      ...message,
      sessionId: viewer.viewedSessionId,
      streamId: LIVE_STREAM_ID,
      seq: viewer.seq,
    };
    viewer.seq += 1;
    socket.send(JSON.stringify(stamped));
    this.counts.delivered += 1;
  }

  private maybePrune(now: number): void {
    if (now - this.prunedAt < PRUNE_EVERY_MS) {
      return;
    }
    this.prunedAt = now;
    for (const [sessionId, state] of this.sessions) {
      if (this.isRelayConnected(sessionId)) {
        // The idle time counts from when the relay leaves.
        state.touchedAt = now;
        continue;
      }
      if (
        state.viewers.size === 0 &&
        state.timers.size === 0 &&
        now - state.touchedAt >= this.limits.idleSessionMs
      ) {
        this.sessions.delete(sessionId);
      }
    }
    for (const relaySessionId of [...this.recordings.keys()]) {
      if (!this.sessions.has(relaySessionId)) {
        this.recordings.delete(relaySessionId);
      }
    }
  }
}

/**
 * Takes the names of drivers who no longer consent out of the cached strategy
 * message. It would otherwise reach a viewer who joins before the next frame.
 */
function redactWithdrawnNames(
  state: SessionState,
  info: SessionInfoMessage,
): void {
  const allowed = new Map<number, string>();
  for (const driver of info.payload.drivers) {
    if (driver.consent) {
      allowed.set(driver.carIdx, driver.displayName);
    }
  }
  /** The same car, without its name when that is no longer allowed. */
  const redact = <Car extends NamedCar>(car: Car) =>
    !car.consent || allowed.get(car.carIdx) === car.displayName
      ? car
      : { ...car, consent: false as const, displayName: null };

  const strategy = state.latest.get("strategy.recommendation");
  if (
    strategy?.type === "strategy.recommendation" &&
    strategy.payload.rivals?.status === "ok"
  ) {
    const { rivals } = strategy.payload;
    const cars = rivals.rivals.map(redact);
    if (cars.some((car, index) => car !== rivals.rivals[index])) {
      state.latest.set("strategy.recommendation", {
        ...strategy,
        payload: { ...strategy.payload, rivals: { ...rivals, rivals: cars } },
      });
    }
  }
  const snapshot = state.latest.get("domain.snapshot");
  if (snapshot?.type === "domain.snapshot") {
    const cars = snapshot.payload.opponents.map(redact);
    if (cars.some((car, index) => car !== snapshot.payload.opponents[index])) {
      state.latest.set("domain.snapshot", {
        ...snapshot,
        payload: { ...snapshot.payload, opponents: cars },
      });
    }
  }
}

type NamedCar = { carIdx: number } & (
  | { consent: true; displayName: string }
  | { consent: false; displayName: null }
);

function isLatestType(type: string): type is LatestType {
  return (LATEST_TYPES as readonly string[]).includes(type);
}

/** How long a viewer ticket stays valid. Long enough to open a socket, no longer. */
// The web app reads the server's clock from this: change `TICKET_LIFETIME_MS` in apps/web too.
export const LIVE_TICKET_TTL_MS = 30_000;

/** Viewer tickets are `plt_` and 43 base64url characters. */
export const LIVE_TICKET = /^plt_[A-Za-z0-9_-]{43}$/;

interface StoredTicket extends LiveGrant {
  ticketExpiresAt: number;
}

/**
 * Short-lived, single-use tickets for the live socket. Browsers cannot set
 * headers on a WebSocket, so the signed-in app trades its Clerk token for a
 * ticket over HTTPS and puts the ticket in the socket URL. The URL's query is
 * never logged.
 */
export class LiveTicketStore {
  private readonly tickets = new Map<string, StoredTicket>();
  private readonly ttlMs: number;
  private readonly maxOutstanding: number;
  private readonly now: () => number;

  constructor(
    options: { ttlMs?: number; maxOutstanding?: number } = {},
    now: () => number = Date.now,
  ) {
    this.ttlMs = options.ttlMs ?? LIVE_TICKET_TTL_MS;
    this.maxOutstanding = options.maxOutstanding ?? 10_000;
    this.now = now;
  }

  get size(): number {
    return this.tickets.size;
  }

  issue(grant: LiveGrant): { ticket: string; expiresAt: Date } {
    const now = this.now();
    if (this.tickets.size >= this.maxOutstanding) {
      this.dropExpired(now);
    }
    while (this.tickets.size >= this.maxOutstanding) {
      // Maps iterate in insertion order, so this is the oldest ticket.
      const oldest = this.tickets.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.tickets.delete(oldest);
    }
    const ticket = `plt_${randomBytes(32).toString("base64url")}`;
    const expiresAt = now + this.ttlMs;
    this.tickets.set(ticket, { ...grant, ticketExpiresAt: expiresAt });
    return { ticket, expiresAt: new Date(expiresAt) };
  }

  /** The ticket's grant, once. Unknown, used and expired tickets give null. */
  redeem(ticket: string): LiveGrant | null {
    const stored = this.tickets.get(ticket);
    if (stored === undefined) {
      return null;
    }
    this.tickets.delete(ticket);
    if (stored.ticketExpiresAt <= this.now()) {
      return null;
    }
    const { ticketExpiresAt: _, ...grant } = stored;
    return grant;
  }

  private dropExpired(now: number): void {
    for (const [ticket, stored] of this.tickets) {
      if (stored.ticketExpiresAt <= now) {
        this.tickets.delete(ticket);
      }
    }
  }
}
