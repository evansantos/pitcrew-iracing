import type {
  DomainSnapshotPayload,
  IncidentEventMessage,
  LapEventMessage,
  PitEventMessage,
  SessionInfoPayload,
  SessionViewersPayload,
  StrategyPayload,
  WireMessage,
} from "@pitcrew/protocol";
import { createStore, type StoreApi } from "zustand/vanilla";

export type LiveStatus =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "ended";

/** Why the live view stopped for good. Nothing reconnects after these. */
export type LiveEndReason =
  | "session_ended"
  | "share_revoked"
  | "share_expired"
  | "not_found"
  | "unauthorized"
  | "upgrade_required"
  | "unavailable";

export type LiveEvent =
  | PitEventMessage
  | IncidentEventMessage
  | LapEventMessage;

export interface LiveState {
  status: LiveStatus;
  endReason: LiveEndReason | null;
  /** The server turned this view away because too many are watching. */
  full: boolean;
  /**
   * The session this view shows. Owners know it up front. Spectators only
   * hold a share code, so the first message pins it.
   */
  sessionId: string | null;
  /** The owner's session. Null for a share link, which can move to the next event. */
  pinnedSessionId: string | null;
  sessionInfo: SessionInfoPayload | null;
  snapshot: DomainSnapshotPayload | null;
  strategy: StrategyPayload | null;
  /**
   * When `strategy` was sent, on this viewer's clock. Null before any. The
   * server's own time can't be compared with a phone whose clock is wrong.
   */
  strategySentAt: number | null;
  /** The same moment as the server wrote it, which tells a plan seen before. */
  strategyStamp: string | null;
  /**
   * Whether a fuel message has already come over the current connection. The
   * first one may be the server's replay of an old one. The rest are new.
   */
  strategyIsLive: boolean;
  /**
   * How far the server's clock is ahead of this viewer's, in milliseconds. The
   * network's delay hides the exact figure, so this is the range it lies in.
   */
  serverAhead: { readonly atLeast: number; readonly atMost: number };
  /** Newest last, at most `MAX_LIVE_EVENTS`. */
  events: readonly LiveEvent[];
  /** Owners only. Spectators never receive viewer counts. */
  viewers: SessionViewersPayload | null;
  /** Highest `seq` applied on the current connection, or -1 before any. */
  lastSeq: number;
}

export type LiveAction =
  | { type: "connecting"; reconnect: boolean }
  /** A socket opened. The server restarts `seq` at 0 on every connection. */
  | { type: "opened" }
  /** The server has no room for this viewer. The connection keeps trying. */
  | { type: "full" }
  /**
   * The server's clock said `serverTime` at some moment between `askedAt`, on
   * this viewer's clock, and now. Both in milliseconds since the epoch.
   */
  | { type: "server_time"; serverTime: number; askedAt: number }
  | { type: "message"; message: WireMessage }
  | { type: "ended"; reason: LiveEndReason }
  | { type: "reset" };

export const MAX_LIVE_EVENTS = 50;

export function initialLiveState(sessionId: string | null = null): LiveState {
  return {
    status: "idle",
    endReason: null,
    full: false,
    sessionId,
    pinnedSessionId: sessionId,
    sessionInfo: null,
    snapshot: null,
    strategy: null,
    strategySentAt: null,
    strategyStamp: null,
    strategyIsLive: false,
    serverAhead: { atLeast: 0, atMost: 0 },
    events: [],
    viewers: null,
    lastSeq: -1,
  };
}

/**
 * Pure reducer for everything the live socket sends. It returns the same
 * state object when a message changes nothing, so subscribers are not woken.
 *
 * - Messages at or below the last `seq` of this connection are duplicates.
 * - Messages for any other session are dropped, so a view never shows the
 *   wrong racer.
 * - Session info, snapshots and strategy are full replacements (the server
 *   replays the latest of each on connect). Events append.
 *
 * `now` is this viewer's clock when the action happened.
 */
export function reduceLive(
  state: LiveState,
  action: LiveAction,
  now: number,
): LiveState {
  switch (action.type) {
    case "connecting": {
      if (state.status === "ended") {
        return state;
      }
      const status = action.reconnect ? "reconnecting" : "connecting";
      return state.status === status ? state : { ...state, status };
    }
    case "opened":
      if (state.status === "ended") {
        return state;
      }
      return {
        ...state,
        status: "open",
        // A share link follows the relay from practice into the race, so a
        // reconnect can land on the race's session.
        sessionId: state.pinnedSessionId,
        lastSeq: -1,
        strategyIsLive: false,
        full: false,
        // The server counts spectators on a new connection only if there are
        // some, so a count from before the drop would never go to zero.
        viewers: state.viewers === null ? null : { spectators: 0, links: [] },
      };
    case "full":
      return state.status === "ended" || state.full
        ? state
        : { ...state, full: true };
    case "server_time":
      return {
        ...state,
        serverAhead: {
          atLeast: action.serverTime - now,
          atMost: action.serverTime - action.askedAt,
        },
      };
    case "ended":
      return { ...state, status: "ended", endReason: action.reason };
    case "reset":
      return initialLiveState(state.pinnedSessionId);
    case "message":
      return applyMessage(state, action.message, now);
  }
}

function applyMessage(
  state: LiveState,
  message: WireMessage,
  now: number,
): LiveState {
  if (state.status === "ended" || message.seq <= state.lastSeq) {
    return state;
  }
  if (state.sessionId !== null && message.sessionId !== state.sessionId) {
    return state;
  }
  const base: LiveState = {
    ...state,
    sessionId: message.sessionId,
    lastSeq: message.seq,
  };
  switch (message.type) {
    case "session.info":
      return { ...base, sessionInfo: message.payload };
    case "domain.snapshot":
      return { ...base, snapshot: message.payload };
    case "strategy.recommendation":
      return {
        ...base,
        strategy: message.payload,
        ...dateStrategy(state, message.sentAt, now),
      };
    case "session.viewers":
      return { ...base, viewers: message.payload };
    case "event.pit":
    case "event.incident":
    case "event.lap":
      return {
        ...base,
        events: [...state.events, message].slice(-MAX_LIVE_EVENTS),
      };
    default:
      // Raw relay frames and protocol errors are not for dashboards.
      return state;
  }
}

/**
 * Puts a fuel message's `sentAt` on this viewer's clock. Its arrival says
 * little: it may be a replay, or have waited in a frozen page.
 *
 * - The first of a connection may be a replay, so it gets the oldest date the
 *   range allows and never looks newer than it is. If this viewer already had
 *   that plan, its date doesn't get newer either.
 * - The rest get the newest, so a slow ticket can't make a running stream look
 *   old. No message arrives before it was sent, so each can narrow the range,
 *   and a running stream soon makes it as exact as its own delay.
 */
function dateStrategy(
  state: LiveState,
  stamp: string,
  now: number,
): Pick<
  LiveState,
  "strategySentAt" | "strategyStamp" | "strategyIsLive" | "serverAhead"
> {
  const sentAt = Date.parse(stamp);
  const atLeast = Math.max(state.serverAhead.atLeast, sentAt - now);
  const atMost = Math.max(state.serverAhead.atMost, atLeast);
  let date = sentAt - atLeast;
  if (!state.strategyIsLive) {
    date = sentAt - atMost;
    if (state.strategySentAt !== null && state.strategyStamp === stamp) {
      date = Math.min(date, state.strategySentAt);
    }
  }
  return {
    strategySentAt: date,
    strategyStamp: stamp,
    strategyIsLive: true,
    serverAhead: { atLeast, atMost },
  };
}

export interface LiveStore extends StoreApi<LiveState> {
  dispatch(action: LiveAction): void;
}

export function createLiveStore(sessionId: string | null = null): LiveStore {
  const store = createStore<LiveState>()(() => initialLiveState(sessionId));
  return {
    ...store,
    dispatch: (action) => {
      const current = store.getState();
      const next = reduceLive(current, action, Date.now());
      if (next !== current) {
        store.setState(next, true);
      }
    },
  };
}
