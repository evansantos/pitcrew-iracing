import { randomBytes } from "node:crypto";
import type {
  DomainSnapshotMessage,
  IncidentEventMessage,
  LapEventMessage,
  PitEventMessage,
  SessionInfoMessage,
  StrategyMessage,
} from "@pitcrew/protocol";
import type { FastifyBaseLogger } from "fastify";

/** Messages the server fans out to web viewers of a live session. */
export type LiveMessage =
  | SessionInfoMessage
  | DomainSnapshotMessage
  | StrategyMessage
  | PitEventMessage
  | IncidentEventMessage
  | LapEventMessage;

type LatestType =
  | "session.info"
  | "domain.snapshot"
  | "strategy.recommendation";

/**
 * Types where only the newest value matters. The hub keeps the latest of each
 * per session and replays them, in this order, to a viewer that (re)connects.
 */
const LATEST_TYPES: readonly LatestType[] = [
  "session.info",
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
  maxViewersPerSession: number;
  /** Above this, a viewer skips latest-wins updates until it drains. */
  softBufferedBytes: number;
  /** Above this, a viewer is too slow to keep and is closed. */
  hardBufferedBytes: number;
  /** A session with no viewers and no messages for this long is forgotten. */
  idleSessionMs: number;
}

export const DEFAULT_LIVE_LIMITS: LiveLimits = {
  sendHz: 15,
  maxViewersPerSession: 8,
  softBufferedBytes: 256 * 1024,
  hardBufferedBytes: 4 * 1024 * 1024,
  idleSessionMs: 15 * 60_000,
};

export const LIVE_CLOSE = {
  goingAway: 1001,
  tryAgainLater: 1013,
  sessionEnded: 4004,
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

export interface LiveGrant {
  userId: string;
  sessionId: string;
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
  seq: number;
  /** Source stream and seq of the last latest-wins message sent, per type. */
  delivered: Map<LatestType, string>;
}

interface SessionState {
  latest: Map<LatestType, LiveMessage>;
  /** Highest source seq seen per source stream, to drop repeats. */
  sourceSeq: Map<string, number>;
  lastSentAt: Map<LatestType, number>;
  timers: Map<LatestType, ReturnType<typeof setTimeout>>;
  viewers: Set<Viewer>;
  touchedAt: number;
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
 * Every message keeps its session's `sessionId` and source `sentAt`, and is
 * re-stamped onto the viewer's own `live` stream with its own `seq`.
 *
 * State is in memory, so it covers one server process. Fan-out across
 * instances waits on EVA-7's hosting choice.
 */
export class LiveHub {
  readonly limits: LiveLimits;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionState>();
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

  /** How many viewers are watching a session right now. */
  viewerCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.viewers.size ?? 0;
  }

  /**
   * Publishes a message to its session's viewers. Returns false when the
   * message was already published, or is older than one already published
   * on the same source stream.
   */
  publish(message: LiveMessage): boolean {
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

    state.latest.set(message.type, message);
    if (THROTTLED_TYPES.has(message.type)) {
      this.schedule(state, message.type, now);
    } else {
      this.flush(state, message.type, now);
    }
    return true;
  }

  /**
   * Adds a viewer whose access to the session was already checked, and sends
   * it the session's latest info, snapshot and strategy. Returns false when
   * the session already has its maximum number of viewers.
   */
  attach(
    socket: LiveSocket,
    grant: LiveGrant,
    log: FastifyBaseLogger,
  ): boolean {
    const now = this.now();
    this.maybePrune(now);
    const state = this.stateFor(grant.sessionId, now);
    if (state.viewers.size >= this.limits.maxViewersPerSession) {
      this.counts.refusedViewers += 1;
      socket.close(LIVE_CLOSE.tryAgainLater, "too_many_viewers");
      return false;
    }

    const viewer: Viewer = {
      socket,
      userId: grant.userId,
      seq: 0,
      delivered: new Map(),
    };
    state.viewers.add(viewer);
    log.info({ sessionId: grant.sessionId }, "live viewer connected");

    socket.on("close", () => {
      state.viewers.delete(viewer);
      state.touchedAt = this.now();
      log.info({ sessionId: grant.sessionId }, "live viewer disconnected");
    });

    for (const type of LATEST_TYPES) {
      const latest = state.latest.get(type);
      if (latest !== undefined) {
        this.deliver(viewer, latest, type);
      }
    }
    return true;
  }

  /** Closes a session's viewers and forgets it, for example once it is deleted. */
  endSession(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state === undefined) {
      return;
    }
    this.sessions.delete(sessionId);
    for (const timer of state.timers.values()) {
      clearTimeout(timer);
    }
    for (const viewer of state.viewers) {
      viewer.socket.close(LIVE_CLOSE.sessionEnded, "session_ended");
    }
    state.viewers.clear();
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
    this.sessions.clear();
  }

  private stateFor(sessionId: string, now: number): SessionState {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        latest: new Map(),
        sourceSeq: new Map(),
        lastSentAt: new Map(),
        timers: new Map(),
        viewers: new Set(),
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

  private deliver(
    viewer: Viewer,
    message: LiveMessage,
    latestType: LatestType | null,
  ): void {
    const socket = viewer.socket;
    if (socket.readyState !== OPEN) {
      return;
    }
    if (socket.bufferedAmount > this.limits.hardBufferedBytes) {
      this.counts.closedSlow += 1;
      socket.close(LIVE_CLOSE.tryAgainLater, "slow_consumer");
      return;
    }
    if (latestType !== null) {
      const source = `${message.streamId}\u0000${message.seq}`;
      if (viewer.delivered.get(latestType) === source) {
        return;
      }
      if (socket.bufferedAmount > this.limits.softBufferedBytes) {
        // A newer one will follow. Events are never skipped.
        this.counts.skippedSlow += 1;
        return;
      }
      viewer.delivered.set(latestType, source);
    }
    const stamped = { ...message, streamId: LIVE_STREAM_ID, seq: viewer.seq };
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
      if (
        state.viewers.size === 0 &&
        state.timers.size === 0 &&
        now - state.touchedAt >= this.limits.idleSessionMs
      ) {
        this.sessions.delete(sessionId);
      }
    }
  }
}

function isLatestType(type: string): type is LatestType {
  return (LATEST_TYPES as readonly string[]).includes(type);
}

/** How long a viewer ticket stays valid. Long enough to open a socket, no longer. */
export const LIVE_TICKET_TTL_MS = 30_000;

/** Viewer tickets are `plt_` and 43 base64url characters. */
export const LIVE_TICKET = /^plt_[A-Za-z0-9_-]{43}$/;

interface StoredTicket extends LiveGrant {
  expiresAt: number;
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
    this.tickets.set(ticket, {
      userId: grant.userId,
      sessionId: grant.sessionId,
      expiresAt,
    });
    return { ticket, expiresAt: new Date(expiresAt) };
  }

  /** The ticket's grant, once. Unknown, used and expired tickets give null. */
  redeem(ticket: string): LiveGrant | null {
    const stored = this.tickets.get(ticket);
    if (stored === undefined) {
      return null;
    }
    this.tickets.delete(ticket);
    if (stored.expiresAt <= this.now()) {
      return null;
    }
    return { userId: stored.userId, sessionId: stored.sessionId };
  }

  private dropExpired(now: number): void {
    for (const [ticket, stored] of this.tickets) {
      if (stored.expiresAt <= now) {
        this.tickets.delete(ticket);
      }
    }
  }
}
