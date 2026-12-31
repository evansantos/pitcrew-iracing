import {
  type ApiLiveTicket,
  parseWireMessage,
  type WireMessage,
} from "@pitcrew/protocol";
import { ApiError, ApiUnavailableError } from "../api";
import type { LiveAction, LiveEndReason } from "./store";

/** The parts of the browser `WebSocket` this client uses. */
export interface LiveSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  close(code?: number, reason?: string): void;
}

export interface LiveConnectionOptions {
  /** `webEnv.wsUrl`. Null means no socket URL is configured. */
  wsUrl: string | null;
  /** Asks the API for a fresh ticket. Called before every attempt. */
  getTicket: () => Promise<ApiLiveTicket>;
  dispatch: (action: LiveAction) => void;
  createSocket?: (url: string) => LiveSocket;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  random?: () => number;
}

export interface LiveConnection {
  /** Closes the socket and stops reconnecting. */
  stop(): void;
}

/**
 * Close codes after which reconnecting cannot help. Mirrors `LIVE_CLOSE` in
 * apps/server. A 1008 (bad or expired ticket) is retried with a new ticket;
 * if access is really gone, the ticket request itself fails with a 404.
 */
export const LIVE_CLOSE_REASONS: Readonly<Record<number, LiveEndReason>> = {
  4004: "session_ended",
  4005: "share_revoked",
  4006: "share_expired",
};

/** 1013: too many viewers, or this client fell too far behind. */
const TRY_AGAIN_LATER = 1013;
const TOO_MANY_VIEWERS = "too_many_viewers";

/**
 * A full session's socket opens and is closed at once. After one of those, a
 * new socket counts as open once a message comes or it has lasted this long,
 * so the page doesn't say it is connected on every try.
 */
const ADMITTED_AFTER_MS = 1_000;

/**
 * How long a ticket lasts (`LIVE_TICKET_TTL_MS` in apps/server). It expires
 * this long after the server made it, which tells the server's clock here.
 */
const TICKET_LIFETIME_MS = 30_000;

/**
 * After this many messages of one type in a row that this page can't read, the
 * server must speak a newer format. That is a second or two of a running
 * stream, so a few bad frames don't end the view.
 */
export const UNREADABLE_LIMIT = 20;

/** What the page shows. It can do without a message of any other type. */
const SHOWN_TYPES: ReadonlySet<unknown> = new Set<WireMessage["type"]>([
  "session.info",
  "domain.snapshot",
  "strategy.recommendation",
]);

function typeOf(input: unknown): unknown {
  return typeof input === "object" && input !== null && "type" in input
    ? input.type
    : undefined;
}

export const LIVE_BACKOFF = {
  baseMs: 500,
  maxMs: 15_000,
  /** Floor after a 1013, so a full session is not hammered. */
  tryAgainLaterMs: 5_000,
} as const;

/**
 * Exponential backoff with jitter: the delay for attempt n is between half
 * and all of min(max, base * 2^(n - 1)).
 */
export function backoffDelay(
  attempt: number,
  random: () => number,
  floorMs = 0,
): number {
  const ceiling = Math.min(
    LIVE_BACKOFF.maxMs,
    LIVE_BACKOFF.baseMs * 2 ** Math.max(0, attempt - 1),
  );
  const delay = ceiling / 2 + (random() * ceiling) / 2;
  return Math.max(floorMs, Math.round(delay));
}

const defaultCreateSocket = (url: string): LiveSocket =>
  new WebSocket(url) as unknown as LiveSocket;

/**
 * One live socket with reconnects. Each attempt gets a new ticket (tickets
 * last 30 seconds and are single use), validates every message against the
 * shared protocol and hands it to `dispatch`. It stops for good on the
 * server's terminal close codes, and on a 401, 403 or 404 for the ticket.
 */
export function startLiveConnection(
  options: LiveConnectionOptions,
): LiveConnection {
  const createSocket = options.createSocket ?? defaultCreateSocket;
  const setTimer =
    options.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer =
    options.clearTimer ??
    ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const random = options.random ?? Math.random;

  let stopped = false;
  let attempt = 0;
  let opened = false;
  let socket: LiveSocket | null = null;
  let timer: unknown = null;
  let full = false;
  let admission: unknown = null;
  /**
   * Unreadable messages in a row, by type. The types take turns, so a snapshot
   * that is fine says nothing about the fuel message next to it.
   */
  const unreadable = new Map<unknown, number>();

  function end(reason: LiveEndReason): void {
    stopped = true;
    options.dispatch({ type: "ended", reason });
  }

  function cancelAdmission(): void {
    if (admission !== null) {
      clearTimer(admission);
      admission = null;
    }
  }

  function admit(): void {
    cancelAdmission();
    full = false;
    options.dispatch({ type: "opened" });
  }

  function retry(floorMs = 0): void {
    if (stopped) {
      return;
    }
    timer = setTimer(
      () => {
        timer = null;
        void connect();
      },
      backoffDelay(attempt, random, floorMs),
    );
  }

  async function connect(): Promise<void> {
    if (stopped) {
      return;
    }
    if (options.wsUrl === null) {
      end("unavailable");
      return;
    }
    options.dispatch({
      type: "connecting",
      reconnect: opened || attempt > 0,
    });
    attempt += 1;

    const askedAt = Date.now();
    let ticket: ApiLiveTicket;
    try {
      ticket = await options.getTicket();
    } catch (error) {
      if (stopped) {
        return;
      }
      const reason = ticketEndReason(error);
      if (reason !== null) {
        end(reason);
      } else {
        retry();
      }
      return;
    }
    if (stopped) {
      return;
    }
    const serverTime = Date.parse(ticket.expiresAt) - TICKET_LIFETIME_MS;
    if (Number.isFinite(serverTime)) {
      options.dispatch({ type: "server_time", serverTime, askedAt });
    }

    const current = createSocket(
      `${options.wsUrl}/live?ticket=${encodeURIComponent(ticket.ticket)}`,
    );
    socket = current;
    current.onopen = () => {
      if (socket !== current || stopped) {
        return;
      }
      opened = true;
      if (full) {
        admission = setTimer(() => {
          admission = null;
          admit();
        }, ADMITTED_AFTER_MS);
        return;
      }
      options.dispatch({ type: "opened" });
    };
    current.onmessage = (event) => {
      if (socket !== current || stopped || typeof event.data !== "string") {
        return;
      }
      let input: unknown;
      try {
        input = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = parseWireMessage(input);
      const type = typeOf(input);
      let tooNew = false;
      if (parsed.ok) {
        unreadable.delete(type);
        if (full) {
          admit();
        }
        // Backoff resets only once data flows, so a socket that opens and
        // is closed at once still backs off.
        attempt = 0;
        options.dispatch({ type: "message", message: parsed.message });
      } else if (parsed.code !== "invalid_message") {
        tooNew = true;
      } else if (SHOWN_TYPES.has(type)) {
        const count = (unreadable.get(type) ?? 0) + 1;
        unreadable.set(type, count);
        tooNew = count >= UNREADABLE_LIMIT;
        if (type === "session.info") {
          // It may be the only one for a long time, so say so at once.
          options.dispatch({ type: "session_info_unreadable" });
        }
      }
      if (tooNew) {
        // The server speaks a newer protocol than this page was built for.
        current.close(1000, "upgrade_required");
        socket = null;
        end("upgrade_required");
      }
    };
    current.onerror = () => {
      // A close event always follows; reconnecting happens there.
    };
    current.onclose = (event) => {
      if (socket !== current || stopped) {
        return;
      }
      socket = null;
      cancelAdmission();
      const reason = LIVE_CLOSE_REASONS[event.code];
      if (reason !== undefined) {
        end(reason);
        return;
      }
      if (event.code === TRY_AGAIN_LATER && event.reason === TOO_MANY_VIEWERS) {
        full = true;
        options.dispatch({ type: "full" });
      }
      retry(event.code === TRY_AGAIN_LATER ? LIVE_BACKOFF.tryAgainLaterMs : 0);
    };
  }

  void connect();

  return {
    stop() {
      if (stopped && socket === null && timer === null) {
        return;
      }
      stopped = true;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      cancelAdmission();
      const open = socket;
      socket = null;
      open?.close(1000, "client closed");
    },
  };
}

function ticketEndReason(error: unknown): LiveEndReason | null {
  if (error instanceof ApiUnavailableError) {
    return "unavailable";
  }
  if (error instanceof ApiError) {
    if (error.status === 404) {
      return "not_found";
    }
    if (error.status === 401 || error.status === 403) {
      return "unauthorized";
    }
  }
  return null;
}
