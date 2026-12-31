import type { ApiLiveTicket } from "@pitcrew/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import {
  backoffDelay,
  LIVE_BACKOFF,
  type LiveSocket,
  startLiveConnection,
  UNREADABLE_LIMIT,
} from "./connection";
import { createLiveStore } from "./store";
import { live, SESSION } from "./test-fixtures";

class FakeSocket implements LiveSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closedWith: number | null = null;

  constructor(readonly url: string) {}

  close(code = 1000): void {
    this.closedWith = code;
  }
  open(): void {
    this.onopen?.();
  }
  send(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  serverClose(code: number, reason = ""): void {
    this.onclose?.({ code, reason });
  }
}

/** A ticket as the server makes one: it lasts 30 seconds by the server's clock. */
function ticketOf(ticket: string, serverNow = Date.now()): ApiLiveTicket {
  return { ticket, expiresAt: new Date(serverNow + 30_000).toISOString() };
}

afterEach(() => {
  vi.useRealTimers();
});

/** Runs a connection against fake sockets, timers and tickets. */
function harness(
  getTicket: () => Promise<ApiLiveTicket> = async () => ticketOf("plt_ticket"),
  wsUrl: string | null = "wss://api.pit.example",
) {
  const store = createLiveStore(SESSION);
  const sockets: FakeSocket[] = [];
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  let tickets = 0;
  const connection = startLiveConnection({
    wsUrl,
    dispatch: store.dispatch,
    getTicket: () => {
      tickets += 1;
      return getTicket();
    },
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as { cleared: boolean }).cleared = true;
    },
    random: () => 1,
  });
  return {
    store,
    sockets,
    timers,
    connection,
    tickets: () => tickets,
    latest: () => {
      const socket = sockets.at(-1);
      if (socket === undefined) throw new Error("no socket yet");
      return socket;
    },
  };
}

/** Lets awaited ticket requests settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("startLiveConnection", () => {
  it("opens the socket on the configured URL with a fresh ticket", async () => {
    const h = harness(async () => ticketOf("plt_a+b"));
    expect(h.store.getState().status).toBe("connecting");
    await settle();
    expect(h.latest().url).toBe("wss://api.pit.example/live?ticket=plt_a%2Bb");
    h.latest().open();
    h.latest().send(live("domain.snapshot", 0));
    expect(h.store.getState().status).toBe("open");
    expect(h.store.getState().snapshot?.player.rpm).toBe(6400);
  });

  it.each([-5, 0, 5])(
    "tells how old a replayed plan is when the viewer's clock is %i minutes off",
    async (minutes) => {
      vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
      const serverNow = Date.now() - minutes * 60_000;
      const h = harness(async () => ticketOf("plt_ticket", serverNow));
      await settle();
      h.latest().open();
      h.latest().send({
        ...live("strategy.recommendation", 0),
        sentAt: new Date(serverNow - 180_000).toISOString(),
      });
      expect(h.store.getState().strategySentAt).toBe(Date.now() - 180_000);
    },
  );

  it("ignores messages that break the wire contract", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    h.latest().onmessage?.({ data: "not json" });
    h.latest().send({ type: "domain.snapshot", version: 1, payload: {} });
    h.latest().onmessage?.({ data: new ArrayBuffer(4) });
    expect(h.store.getState().snapshot).toBeNull();
    expect(h.store.getState().status).toBe("open");
  });

  it("reconnects with a new ticket after a dropped socket", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    h.latest().send(live("domain.snapshot", 9));
    h.latest().serverClose(1006);
    expect(h.store.getState().status).toBe("open");
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]?.ms).toBe(LIVE_BACKOFF.baseMs);

    h.timers[0]?.run();
    expect(h.store.getState().status).toBe("reconnecting");
    await settle();
    expect(h.tickets()).toBe(2);
    expect(h.sockets).toHaveLength(2);
    h.latest().open();
    // The server starts seq at 0 again on the new socket.
    h.latest().send(live("strategy.recommendation", 0));
    expect(h.store.getState().strategy).not.toBeNull();
  });

  it("backs off further while nothing gets through", async () => {
    const h = harness();
    await settle();
    for (let i = 0; i < 6; i += 1) {
      h.latest().open();
      h.latest().serverClose(1006);
      h.timers.at(-1)?.run();
      await settle();
    }
    expect(h.timers.map((timer) => timer.ms)).toEqual([
      500, 1000, 2000, 4000, 8000, 15_000,
    ]);
  });

  it("waits longer when the session is full", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    h.latest().serverClose(1013, "too_many_viewers");
    expect(h.timers[0]?.ms).toBe(LIVE_BACKOFF.tryAgainLaterMs);
  });

  it("keeps saying the session is full while each try is turned away", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    h.latest().serverClose(1013, "too_many_viewers");
    expect(h.store.getState().full).toBe(true);

    h.timers[0]?.run();
    await settle();
    h.latest().open();
    // The socket opened, but that doesn't mean there is room.
    expect(h.store.getState().full).toBe(true);
    expect(h.store.getState().status).toBe("reconnecting");
    const admission = h.timers.at(-1);
    h.latest().serverClose(1013, "too_many_viewers");
    expect(admission?.cleared).toBe(true);
    expect(h.store.getState().full).toBe(true);
    expect(h.timers.at(-1)?.ms).toBeGreaterThanOrEqual(
      LIVE_BACKOFF.tryAgainLaterMs,
    );
  });

  it.each(["a message", "a socket that stays open"])(
    "stops saying the session is full after %s",
    async (sign) => {
      const h = harness();
      await settle();
      h.latest().open();
      h.latest().serverClose(1013, "too_many_viewers");
      h.timers[0]?.run();
      await settle();
      h.latest().open();
      if (sign === "a message") {
        h.latest().send(live("domain.snapshot", 0));
        expect(h.store.getState().snapshot).not.toBeNull();
        expect(h.timers.at(-1)?.cleared).toBe(true);
      } else {
        h.timers.at(-1)?.run();
      }
      expect(h.store.getState().full).toBe(false);
      expect(h.store.getState().status).toBe("open");
    },
  );

  it("doesn't call a viewer that fell behind a full session", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    h.latest().serverClose(1013, "too_slow");
    expect(h.store.getState().full).toBe(false);
  });

  it.each([
    [4004, "session_ended"],
    [4005, "share_revoked"],
    [4006, "share_expired"],
  ] as const)("stops for good on close code %i", async (code, reason) => {
    const h = harness();
    await settle();
    h.latest().open();
    h.latest().serverClose(code);
    expect(h.store.getState().status).toBe("ended");
    expect(h.store.getState().endReason).toBe(reason);
    expect(h.timers).toHaveLength(0);
  });

  it("retries a rejected ticket, then stops when access is gone", async () => {
    let status = 0;
    const h = harness(async () => {
      if (status !== 0) throw new ApiError(status, null);
      return ticketOf("plt_ticket");
    });
    await settle();
    h.latest().serverClose(1008, "unauthorized");
    expect(h.timers).toHaveLength(1);
    status = 404;
    h.timers[0]?.run();
    await settle();
    expect(h.store.getState().endReason).toBe("not_found");
    expect(h.timers).toHaveLength(1);
  });

  it("retries when the ticket request fails for a passing reason", async () => {
    let fail = true;
    const h = harness(async () => {
      if (fail) throw new ApiError(429, null);
      return ticketOf("plt_ticket");
    });
    await settle();
    expect(h.sockets).toHaveLength(0);
    expect(h.timers).toHaveLength(1);
    fail = false;
    h.timers[0]?.run();
    await settle();
    expect(h.sockets).toHaveLength(1);
  });

  it("ends at once when no socket URL is configured", async () => {
    const h = harness(undefined, null);
    await settle();
    expect(h.store.getState().endReason).toBe("unavailable");
    expect(h.tickets()).toBe(0);
  });

  it("stops on upgrade_required", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    h.latest().send({ ...live("domain.snapshot", 0), version: 0 });
    expect(h.store.getState().endReason).toBe("upgrade_required");
    expect(h.latest().closedWith).toBe(1000);
  });

  it("stops when the server's protocol is newer than this page", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    h.latest().send({ ...live("domain.snapshot", 0), version: 2 });
    expect(h.store.getState().endReason).toBe("upgrade_required");
  });

  /** A fuel message with a field this page has never heard of. */
  function newerFuel(seq: number) {
    const message = live("strategy.recommendation", seq);
    return { ...message, payload: { ...message.payload, fromTheFuture: 1 } };
  }

  it("asks for a reload when every fuel message is unreadable, though snapshots are fine", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    for (let i = 0; i < UNREADABLE_LIMIT; i += 1) {
      expect(h.store.getState().status).toBe("open");
      h.latest().send(live("domain.snapshot", 2 * i));
      h.latest().send(newerFuel(2 * i + 1));
    }
    expect(h.store.getState().status).toBe("ended");
    expect(h.store.getState().endReason).toBe("upgrade_required");
    expect(h.latest().closedWith).toBe(1000);
  });

  it("says at once that the session details are unreadable, until they are not", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    const info = live("session.info", 0);
    h.latest().send({ ...info, payload: { ...info.payload, newField: 1 } });
    expect(h.store.getState().sessionInfoUnreadable).toBe(true);
    // Good numbers don't make up for it, and one bad message ends nothing.
    h.latest().send(live("domain.snapshot", 1));
    h.latest().send(live("strategy.recommendation", 2));
    expect(h.store.getState()).toMatchObject({
      status: "open",
      sessionInfo: null,
      sessionInfoUnreadable: true,
    });
    h.latest().send(live("session.info", 3));
    expect(h.store.getState().sessionInfoUnreadable).toBe(false);
    expect(h.store.getState().sessionInfo).not.toBeNull();
    // Nor is another kind of message about the session details.
    h.latest().send(newerFuel(4));
    expect(h.store.getState().sessionInfoUnreadable).toBe(false);
  });

  it("puts up with a few bad messages, and with types it doesn't show", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    for (let round = 0; round < 3; round += 1) {
      for (let i = 1; i < UNREADABLE_LIMIT; i += 1) {
        h.latest().send(newerFuel(100 * round + i));
      }
      h.latest().send(live("strategy.recommendation", 100 * round + 99));
    }
    for (let i = 0; i < 2 * UNREADABLE_LIMIT; i += 1) {
      h.latest().send({ ...live("event.lap", 400 + i), type: "event.new" });
    }
    expect(h.store.getState().status).toBe("open");
  });

  it("closes the socket and cancels a pending retry on stop", async () => {
    const h = harness();
    await settle();
    h.latest().open();
    h.connection.stop();
    expect(h.latest().closedWith).toBe(1000);
    h.latest().serverClose(1000);
    expect(h.timers).toHaveLength(0);

    const pending = harness();
    await settle();
    pending.latest().serverClose(1006);
    pending.connection.stop();
    expect(pending.timers[0]?.cleared).toBe(true);
  });

  it("opens no socket when stopped while the ticket is in flight", async () => {
    const h = harness();
    h.connection.stop();
    await settle();
    expect(h.sockets).toHaveLength(0);
  });
});

describe("backoffDelay", () => {
  it("stays between half and all of the capped ceiling", () => {
    expect(backoffDelay(1, () => 0)).toBe(250);
    expect(backoffDelay(1, () => 1)).toBe(500);
    expect(backoffDelay(30, () => 0.5)).toBe(11_250);
    expect(backoffDelay(1, () => 0, 5_000)).toBe(5_000);
  });
});
