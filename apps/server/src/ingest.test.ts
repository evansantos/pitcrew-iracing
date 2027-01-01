import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { protocolErrorMessageSchema } from "@pitcrew/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { WebSocket } from "ws";
import { buildServer } from "./app.js";
import type { AuthVerifier } from "./auth.js";
import { InvalidTokenError } from "./auth.js";
import { loadConfig } from "./config.js";
import type { AppDatabase } from "./db/client.js";
import {
  createPairingCode,
  createSession,
  createUser,
  redeemPairingCode,
} from "./db/records.js";
import { startTestDatabase } from "./db/test-database.js";
import {
  ADMISSION_MAX_BYTES,
  ADMISSION_TIMEOUT_MS,
  ADR_UPSTREAM_SEND_HZ,
  DEFAULT_INGEST_LIMITS,
  INGEST_CLOSE,
  type IngestedMessage,
  IngestGateway,
  type IngestLimits,
  REJECT_NOTICE_MS,
} from "./ingest.js";

const testVerifier: AuthVerifier = {
  async verify(token) {
    if (!token.startsWith("user.")) {
      throw new InvalidTokenError("not a test token");
    }
    return { subject: token.slice("user.".length) };
  },
};

function bearer(value: string) {
  return { authorization: `Bearer ${value}` };
}

/**
 * injectWS builds a request with no socket address, which the rate limiter
 * keys on. A real upgrade always has one.
 */
function upgrade(headers: Record<string, string> = {}) {
  return { headers, socket: { remoteAddress: "127.0.0.1" } } as never;
}

/**
 * Synthetic stand-in frame from packages/protocol. EVA-14's last criterion
 * swaps these for EVA-7's real anonymized captures once they exist.
 */
const syntheticFrame = (
  JSON.parse(
    readFileSync(
      new URL(
        "../../../packages/protocol/fixtures/synthetic/SYNTHETIC-race-lap-limited-64.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { message: { payload: Record<string, unknown> } }
).message;

function frame(
  sessionId: string,
  seq: number,
  overrides: { streamId?: string; payload?: Record<string, unknown> } = {},
) {
  return {
    ...syntheticFrame,
    streamId: overrides.streamId ?? "relay-stream",
    sessionId,
    seq,
    sentAt: new Date().toISOString(),
    payload: { ...syntheticFrame.payload, ...overrides.payload },
  };
}

function send(socket: WebSocket, message: unknown) {
  socket.send(JSON.stringify(message));
}

function closed(socket: WebSocket) {
  return new Promise<{ code: number; reason: string }>((resolve) => {
    socket.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString() });
    });
  });
}

function nextMessage(socket: WebSocket) {
  return new Promise<unknown>((resolve) => {
    socket.once("message", (data) => {
      resolve(JSON.parse(String(data)));
    });
  });
}

describe("relay ingest gateway", () => {
  let database: AppDatabase;
  let closeDatabase: () => Promise<void> = async () => {};
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    const test = await startTestDatabase();
    database = test.db;
    closeDatabase = test.close;
  }, 120_000);

  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.terminate();
    }
    await Promise.all(apps.splice(0).map(async (app) => app.close()));
  });

  afterAll(async () => {
    await closeDatabase();
  });

  async function createApp(
    options: { gateway?: IngestGateway; limits?: Partial<IngestLimits> } = {},
  ) {
    const gateway =
      options.gateway ??
      new IngestGateway({ ...DEFAULT_INGEST_LIMITS, ...options.limits });
    const app = await buildServer(
      loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
      }),
      { database, verifier: testVerifier, ingestGateway: gateway },
    );
    apps.push(app);
    // injectWS, unlike inject, does not wait for the app to be ready.
    await app.ready();
    return { app, gateway };
  }

  let subjects = 0;

  /** A user with one paired relay device and one session for it. */
  async function relayWithSession() {
    subjects += 1;
    const user = await createUser(database, `user_ingest_${subjects}`);
    const { code } = await createPairingCode(database, user.id);
    const paired = await redeemPairingCode(database, { code, label: "Rig" });
    if (paired === null) {
      throw new Error("pairing failed");
    }
    const session = await createSession(database, {
      ownerUserId: user.id,
      relayDeviceId: paired.device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date(),
      recordingObjectKey: null,
    });
    return {
      subject: user.clerkSubject,
      userId: user.id,
      deviceId: paired.device.id,
      token: paired.token,
      sessionId: session.id,
    };
  }

  async function connect(
    app: FastifyInstance,
    token: string,
    sessionId: string,
  ) {
    const socket = await app.injectWS(
      `/relay/ingest?sessionId=${sessionId}`,
      upgrade(bearer(token)),
    );
    sockets.push(socket);
    return socket;
  }

  function collect(gateway: IngestGateway, sessionId: string) {
    const received: IngestedMessage[] = [];
    gateway.subscribe(sessionId, (ingested) => {
      received.push(ingested);
    });
    return received;
  }

  describe("POST /relay/sessions", () => {
    it("creates a session for the token's owner and device", async () => {
      const { app } = await createApp();
      const relay = await relayWithSession();

      const response = await app.inject({
        method: "POST",
        url: "/relay/sessions",
        headers: bearer(relay.token),
        payload: {
          trackName: "Interlagos",
          carName: "Porsche 911 GT3 R",
          sessionType: "race",
          startedAt: "2026-12-06T12:00:00.000Z",
        },
      });

      expect(response.statusCode).toBe(201);
      const { sessionId } = response.json<{ sessionId: string }>();
      const owned = await app.inject({
        method: "GET",
        url: `/api/sessions/${sessionId}`,
        headers: bearer(`user.${relay.subject}`),
      });
      expect(owned.statusCode).toBe(200);
      expect(owned.json()).toMatchObject({ trackName: "Interlagos" });
    });

    it("requires a relay token", async () => {
      const { app } = await createApp();
      const response = await app.inject({
        method: "POST",
        url: "/relay/sessions",
        payload: {
          trackName: "Spa",
          carName: "GT3",
          sessionType: "race",
          startedAt: "2026-12-06T12:00:00.000Z",
        },
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe("connecting", () => {
    it("rejects a connection without a token", async () => {
      const { app } = await createApp();
      const relay = await relayWithSession();
      await expect(
        app.injectWS(`/relay/ingest?sessionId=${relay.sessionId}`, upgrade()),
      ).rejects.toThrow(/401/);
    });

    it("rejects a malformed or unknown token", async () => {
      const { app } = await createApp();
      const relay = await relayWithSession();
      await expect(
        connect(app, "pcr_not-a-real-token", relay.sessionId),
      ).rejects.toThrow(/401/);
      await expect(
        connect(app, `pcr_${"A".repeat(43)}`, relay.sessionId),
      ).rejects.toThrow(/401/);
    });

    it("refuses another owner's session as not found", async () => {
      const { app } = await createApp();
      const mine = await relayWithSession();
      const theirs = await relayWithSession();
      await expect(connect(app, mine.token, theirs.sessionId)).rejects.toThrow(
        /404/,
      );
    });

    it("refuses a missing session id", async () => {
      const { app } = await createApp();
      const relay = await relayWithSession();
      await expect(
        app.injectWS("/relay/ingest", upgrade(bearer(relay.token))),
      ).rejects.toThrow(/400/);
    });
  });

  describe("messages", () => {
    it("routes a valid frame to its session with identity from the token", async () => {
      const { app, gateway } = await createApp();
      const relay = await relayWithSession();
      const received = collect(gateway, relay.sessionId);
      const socket = await connect(app, relay.token, relay.sessionId);

      send(socket, frame(relay.sessionId, 0));

      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received[0]).toMatchObject({
        ownerUserId: relay.userId,
        deviceId: relay.deviceId,
        sessionId: relay.sessionId,
        message: { type: "relay.raw_frame", seq: 0 },
      });
      expect(gateway.metrics().accepted).toBe(1);
    });

    it("closes the connection when a frame names another session", async () => {
      const { app, gateway } = await createApp();
      const relay = await relayWithSession();
      const other = await relayWithSession();
      const mine = collect(gateway, relay.sessionId);
      const theirs = collect(gateway, other.sessionId);
      const socket = await connect(app, relay.token, relay.sessionId);
      const done = closed(socket);

      send(socket, frame(other.sessionId, 0));

      expect(await done).toEqual({
        code: INGEST_CLOSE.policyViolation,
        reason: "session_mismatch",
      });
      expect(mine).toHaveLength(0);
      expect(theirs).toHaveLength(0);
      expect(gateway.metrics().rejected.session_mismatch).toBe(1);
    });

    it("drops bad frames without closing, and keeps accepting good ones", async () => {
      const { app, gateway } = await createApp();
      const relay = await relayWithSession();
      const received = collect(gateway, relay.sessionId);
      const socket = await connect(app, relay.token, relay.sessionId);

      socket.send("{not json");
      socket.send(Buffer.from([1, 2, 3]));
      send(
        socket,
        frame(relay.sessionId, 0, { payload: { FuelLevel: "half" } }),
      );
      send(
        socket,
        frame(relay.sessionId, 1, {
          payload: { CarIdxPosition: Array<number>(63).fill(0) },
        }),
      );
      send(socket, frame(relay.sessionId, 2));

      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received[0]?.message.seq).toBe(2);
      expect(gateway.metrics().rejected).toMatchObject({
        invalid_json: 1,
        binary: 1,
        invalid_message: 2,
      });
      expect(socket.readyState).toBe(socket.OPEN);
    });

    it("refuses message types only the server sends", async () => {
      const { app, gateway } = await createApp();
      const relay = await relayWithSession();
      const received = collect(gateway, relay.sessionId);
      const socket = await connect(app, relay.token, relay.sessionId);

      send(socket, {
        version: 1,
        type: "error",
        streamId: "relay-stream",
        sessionId: relay.sessionId,
        seq: 0,
        sentAt: new Date().toISOString(),
        payload: {
          code: "upgrade_required",
          message: "spoofed",
          rejectedVersion: 0,
          currentVersion: 1,
          acceptedVersions: [1],
        },
      });

      await vi.waitFor(() =>
        expect(gateway.metrics().rejected.unsupported_type).toBe(1),
      );
      expect(received).toHaveLength(0);
    });

    it("drops a repeated or older sequence number", async () => {
      const { app, gateway } = await createApp();
      const relay = await relayWithSession();
      const received = collect(gateway, relay.sessionId);
      const socket = await connect(app, relay.token, relay.sessionId);

      send(socket, frame(relay.sessionId, 5));
      send(socket, frame(relay.sessionId, 5));
      send(socket, frame(relay.sessionId, 4));
      send(socket, frame(relay.sessionId, 6));

      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received.map((ingested) => ingested.message.seq)).toEqual([5, 6]);
      expect(gateway.metrics().rejected.out_of_order).toBe(2);
    });

    it("answers an old protocol version with an upgrade error, then closes", async () => {
      const { app, gateway } = await createApp();
      const relay = await relayWithSession();
      const socket = await connect(app, relay.token, relay.sessionId);
      const reply = nextMessage(socket);
      const done = closed(socket);

      send(socket, { ...frame(relay.sessionId, 0), version: 0 });

      const error = protocolErrorMessageSchema.parse(await reply);
      expect(error.payload.code).toBe("upgrade_required");
      expect(error.sessionId).toBe(relay.sessionId);
      expect((await done).code).toBe(INGEST_CLOSE.policyViolation);
      expect(gateway.metrics().rejected.unsupported_version).toBe(1);
    });

    it("closes the connection on an oversized message", async () => {
      const { app, gateway } = await createApp({
        limits: { maxMessageBytes: 1024 },
      });
      const relay = await relayWithSession();
      const socket = await connect(app, relay.token, relay.sessionId);
      const done = closed(socket);

      send(socket, frame(relay.sessionId, 0));

      expect((await done).code).toBe(INGEST_CLOSE.tooLarge);
      expect(gateway.metrics().rejected.oversized).toBe(1);
    });
  });

  describe("limits per token", () => {
    it("drops messages over the token's rate", async () => {
      // A frozen clock, so the bucket never refills during the test.
      const gateway = new IngestGateway(
        { ...DEFAULT_INGEST_LIMITS, messagesPerSecond: 1, burst: 2 },
        () => 0,
      );
      const { app } = await createApp({ gateway });
      const relay = await relayWithSession();
      const received = collect(gateway, relay.sessionId);
      const socket = await connect(app, relay.token, relay.sessionId);

      for (let seq = 0; seq < 5; seq += 1) {
        send(socket, frame(relay.sessionId, seq));
      }

      await vi.waitFor(() =>
        expect(gateway.metrics().rejected.rate_limited).toBe(3),
      );
      expect(received).toHaveLength(2);
    });

    it("keeps the budget across reconnects", async () => {
      const gateway = new IngestGateway(
        { ...DEFAULT_INGEST_LIMITS, messagesPerSecond: 1, burst: 1 },
        () => 0,
      );
      const { app } = await createApp({ gateway });
      const relay = await relayWithSession();
      const received = collect(gateway, relay.sessionId);

      const first = await connect(app, relay.token, relay.sessionId);
      send(first, frame(relay.sessionId, 0));
      await vi.waitFor(() => expect(received).toHaveLength(1));

      const second = await connect(app, relay.token, relay.sessionId);
      send(second, frame(relay.sessionId, 0, { streamId: "after-reconnect" }));
      await vi.waitFor(() =>
        expect(gateway.metrics().rejected.rate_limited).toBe(1),
      );
      expect(received).toHaveLength(1);
    });

    it("limits how many streams one connection may open", async () => {
      const { app, gateway } = await createApp({
        limits: { maxStreamsPerConnection: 2 },
      });
      const relay = await relayWithSession();
      const received = collect(gateway, relay.sessionId);
      const socket = await connect(app, relay.token, relay.sessionId);

      for (const streamId of ["a", "b", "c"]) {
        send(socket, frame(relay.sessionId, 0, { streamId }));
      }

      await vi.waitFor(() =>
        expect(gateway.metrics().rejected.too_many_streams).toBe(1),
      );
      expect(received).toHaveLength(2);
    });
  });

  describe("one connection per token", () => {
    it("lets the newest connection win, and the stale one can't evict it", async () => {
      const { app, gateway } = await createApp();
      const relay = await relayWithSession();
      const received = collect(gateway, relay.sessionId);

      const older = await connect(app, relay.token, relay.sessionId);
      const olderClosed = closed(older);
      const newer = await connect(app, relay.token, relay.sessionId);

      expect(await olderClosed).toEqual({
        code: INGEST_CLOSE.replaced,
        reason: "replaced",
      });
      expect(gateway.connectionFor(relay.deviceId)).not.toBeNull();
      expect(gateway.metrics()).toMatchObject({
        openConnections: 1,
        replacedConnections: 1,
      });

      send(newer, frame(relay.sessionId, 0));
      await vi.waitFor(() => expect(received).toHaveLength(1));
    });

    it("disconnects a revoked token and refuses it afterwards", async () => {
      const { app, gateway } = await createApp();
      const relay = await relayWithSession();
      const socket = await connect(app, relay.token, relay.sessionId);
      const done = closed(socket);

      const revoke = await app.inject({
        method: "DELETE",
        url: `/api/relay/devices/${relay.deviceId}`,
        headers: bearer(`user.${relay.subject}`),
      });

      expect(revoke.statusCode).toBe(204);
      expect(await done).toEqual({
        code: INGEST_CLOSE.revoked,
        reason: "revoked",
      });
      expect(gateway.connectionFor(relay.deviceId)).toBeNull();
      await expect(connect(app, relay.token, relay.sessionId)).rejects.toThrow(
        /401/,
      );
    });
  });

  describe("load", () => {
    it(`handles 20 relays at the ADR send rate (${ADR_UPSTREAM_SEND_HZ} Hz) with p95 under 50 ms`, async () => {
      const { app, gateway } = await createApp();
      const relays = await Promise.all(
        Array.from({ length: 20 }, async () => relayWithSession()),
      );
      const sentAt = new Map<string, number>();
      const latencies: number[] = [];
      for (const relay of relays) {
        gateway.subscribe(relay.sessionId, (ingested) => {
          const key = `${ingested.sessionId}:${ingested.message.seq}`;
          const start = sentAt.get(key);
          if (start !== undefined) {
            latencies.push(performance.now() - start);
          }
        });
      }
      const sockets = await Promise.all(
        relays.map(async (relay) => connect(app, relay.token, relay.sessionId)),
      );

      const seconds = 2;
      const framesPerRelay = ADR_UPSTREAM_SEND_HZ * seconds;
      const intervalMs = 1000 / ADR_UPSTREAM_SEND_HZ;
      for (let seq = 0; seq < framesPerRelay; seq += 1) {
        relays.forEach((relay, index) => {
          const socket = sockets[index];
          if (socket === undefined) return;
          sentAt.set(`${relay.sessionId}:${seq}`, performance.now());
          send(socket, frame(relay.sessionId, seq));
        });
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }

      const expected = relays.length * framesPerRelay;
      await vi.waitFor(() => expect(latencies).toHaveLength(expected), {
        timeout: 5_000,
      });
      const sorted = [...latencies].sort((a, b) => a - b);
      const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? Infinity;
      expect(p95).toBeLessThan(50);
      expect(gateway.metrics().accepted).toBe(expected);
      expect(
        Object.values(gateway.metrics().rejected).reduce((a, b) => a + b, 0),
      ).toBe(0);
    }, 30_000);
  });
});

describe("refused messages", () => {
  const sessionId = "session-a";
  const canonicalInfo = (
    JSON.parse(
      readFileSync(
        new URL(
          "../../../packages/protocol/fixtures/canonical.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { sessionInfo: Record<string, unknown> }
  ).sessionInfo;

  function info(seq: number) {
    return { ...canonicalInfo, streamId: "relay-stream", sessionId, seq };
  }

  class FakeRelay extends EventEmitter {
    readyState = 1;
    readonly got: Array<ReturnType<typeof protocolErrorMessageSchema.parse>> =
      [];
    send(data: string): void {
      this.got.push(protocolErrorMessageSchema.parse(JSON.parse(data)));
    }
    close(code = 1000): void {
      this.readyState = 3;
      this.emit("close", code);
    }
    deliver(message: unknown): void {
      const text =
        typeof message === "string" ? message : JSON.stringify(message);
      this.emit("message", Buffer.from(text), false);
    }
  }

  function setup(limits: Partial<IngestLimits> = {}) {
    const clock = { now: 0 };
    const gateway = new IngestGateway(
      { ...DEFAULT_INGEST_LIMITS, ...limits },
      () => clock.now,
    );
    const warned: Array<Record<string, unknown>> = [];
    const debugged: Array<Record<string, unknown>> = [];
    const log = {
      info() {},
      error() {},
      warn: (fields: Record<string, unknown>) => warned.push(fields),
      debug: (fields: Record<string, unknown>) => debugged.push(fields),
    } as unknown as FastifyBaseLogger;
    const accepted: IngestedMessage[] = [];
    gateway.onAccepted((ingested) => accepted.push(ingested));
    const connect = (confirm?: () => Promise<boolean>) => {
      const relay = new FakeRelay();
      gateway.attach(
        relay as unknown as WebSocket,
        { ownerUserId: "owner", deviceId: "device", sessionId },
        log,
        confirm,
      );
      return relay;
    };
    return { clock, gateway, warned, debugged, accepted, connect };
  }

  describe("before a relay is confirmed", () => {
    /** A confirmation the test gives, refuses or fails. */
    function pending() {
      let resolve: (allowed: boolean) => void = () => {};
      let reject: (error: Error) => void = () => {};
      const answer = new Promise<boolean>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      return {
        confirm: () => answer,
        resolve: (allowed: boolean) => resolve(allowed),
        reject: (error: Error) => reject(error),
      };
    }
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const closes = (relay: FakeRelay) => {
      const codes: number[] = [];
      relay.on("close", (code) => codes.push(code));
      return codes;
    };

    it("uses nothing it sends, and then all of it in order", async () => {
      const { accepted, connect } = setup();
      const check = pending();
      const relay = connect(check.confirm);
      relay.deliver(frame(sessionId, 0));
      relay.deliver(frame(sessionId, 1));
      await settle();
      expect(accepted).toEqual([]);
      check.resolve(true);
      await settle();
      relay.deliver(frame(sessionId, 2));
      expect(accepted.map(({ message }) => message.seq)).toEqual([0, 1, 2]);
    });

    it("keeps a session.info behind more frames than the rate allows", async () => {
      const { accepted, connect } = setup({ burst: 3 });
      const check = pending();
      const relay = connect(check.confirm);
      for (let i = 0; i < 20; i += 1) {
        relay.deliver(frame(sessionId, i));
      }
      relay.deliver(info(20));
      relay.deliver(frame(sessionId, 21));
      check.resolve(true);
      await settle();
      // The frames over the rate go. What starts the next event does not.
      expect(accepted.map(({ message }) => message.seq)).toEqual([0, 1, 2, 20]);
    });

    it("turns away a relay that sends more than can wait, and uses none of it", async () => {
      const { accepted, connect, gateway } = setup({ burst: 3 });
      const check = pending();
      const relay = connect(check.confirm);
      const codes = closes(relay);
      for (let i = 0; i < 30; i += 1) {
        relay.deliver(frame(sessionId, i));
      }
      expect(codes).toEqual([]);
      relay.deliver(info(30));
      expect(codes).toEqual([INGEST_CLOSE.tryAgainLater]);
      relay.deliver(frame(sessionId, 31));
      check.resolve(true);
      await settle();
      expect(accepted).toEqual([]);
      expect(gateway.hasSession(sessionId)).toBe(false);

      // It connects again.
      const again = connect(async () => true);
      again.deliver(frame(sessionId, 0));
      await settle();
      expect(accepted).toHaveLength(1);
    });

    it("counts what waits in bytes, the next message included", async () => {
      const { connect } = setup({ burst: 1000 });
      const size = 1024 * 1024;
      // Two bytes a letter, so half as many letters.
      const text = "é".repeat(size / 2);
      const full = ADMISSION_MAX_BYTES / size;
      const relay = connect(pending().confirm);
      const codes = closes(relay);
      for (let i = 0; i < full; i += 1) {
        relay.deliver(text);
      }
      expect(codes).toEqual([]);
      relay.deliver("x");
      expect(codes).toEqual([INGEST_CLOSE.tryAgainLater]);
    });

    it("uses nothing after a revoke, whatever the check says later", async () => {
      const { accepted, connect, gateway } = setup();
      const check = pending();
      const relay = connect(check.confirm);
      const codes = closes(relay);
      relay.deliver(frame(sessionId, 0));
      expect(gateway.disconnectDevice("device")).toBe(true);
      relay.deliver(frame(sessionId, 1));
      check.resolve(true);
      await settle();
      expect(accepted).toEqual([]);
      expect(codes).toEqual([INGEST_CLOSE.revoked]);
    });

    it("closes one that is not allowed any more", async () => {
      const { accepted, connect, gateway } = setup();
      const check = pending();
      const relay = connect(check.confirm);
      const codes = closes(relay);
      relay.deliver(frame(sessionId, 0));
      check.resolve(false);
      await settle();
      expect(accepted).toEqual([]);
      expect(codes).toEqual([INGEST_CLOSE.revoked]);
      expect(gateway.hasSession(sessionId)).toBe(false);
    });

    it("closes one it can't confirm, at once or after five seconds", async () => {
      vi.useFakeTimers();
      try {
        const { accepted, connect, gateway } = setup();
        const failing = pending();
        const first = connect(failing.confirm);
        const firstCodes = closes(first);
        first.deliver(frame(sessionId, 0));
        failing.reject(new Error("connection terminated"));
        await vi.advanceTimersByTimeAsync(0);
        expect(firstCodes).toEqual([INGEST_CLOSE.tryAgainLater]);

        const hanging = connect(pending().confirm);
        const hangingCodes = closes(hanging);
        hanging.deliver(frame(sessionId, 0));
        await vi.advanceTimersByTimeAsync(ADMISSION_TIMEOUT_MS - 1);
        expect(hangingCodes).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(hangingCodes).toEqual([INGEST_CLOSE.tryAgainLater]);
        expect(accepted).toEqual([]);
        expect(gateway.hasSession(sessionId)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves a newer connection alone when an older check fails", async () => {
      const { accepted, connect, gateway } = setup();
      const old = pending();
      connect(old.confirm);
      const check = pending();
      const relay = connect(check.confirm);
      const codes = closes(relay);
      check.resolve(true);
      old.reject(new Error("connection terminated"));
      await settle();
      relay.deliver(frame(sessionId, 0));
      expect(accepted).toHaveLength(1);
      expect(codes).toEqual([]);
      expect(gateway.hasSession(sessionId)).toBe(true);
    });
  });

  it("tells the relay which fields failed, without their values", () => {
    const { connect, warned } = setup();
    const relay = connect();

    relay.deliver(
      frame(sessionId, 0, {
        payload: { FuelLevel: "secret-value", NewSdkVar: "other-secret" },
      }),
    );

    expect(relay.got).toHaveLength(1);
    expect(relay.got[0]).toMatchObject({
      type: "error",
      streamId: "server",
      sessionId,
      seq: 0,
      payload: { code: "message_rejected", reason: "invalid_message" },
    });
    const detail = relay.got[0]?.payload.detail ?? "";
    expect(detail.split(", ").sort()).toEqual([
      "payload.(unknown field)",
      "payload.FuelLevel",
    ]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ reason: "invalid_message" });
    expect(JSON.stringify([relay.got, warned])).not.toContain("secret");
  });

  it("repeats a notice at most every few seconds per reason, and warns once", () => {
    const { clock, connect, warned, debugged } = setup();
    const relay = connect();
    const reasons = () => relay.got.map((error) => error.payload.reason);

    for (let i = 0; i < 10; i += 1) {
      relay.deliver("{not json");
    }
    relay.deliver(frame(sessionId, 3));
    relay.deliver(frame(sessionId, 3));
    expect(reasons()).toEqual(["invalid_json", "out_of_order"]);

    clock.now = REJECT_NOTICE_MS - 1;
    relay.deliver("{not json");
    expect(reasons()).toHaveLength(2);
    clock.now = REJECT_NOTICE_MS;
    relay.deliver("{not json");
    expect(reasons()).toEqual(["invalid_json", "out_of_order", "invalid_json"]);
    expect(relay.got.map((error) => error.seq)).toEqual([0, 1, 2]);

    expect(warned.map((fields) => fields.reason)).toEqual([
      "invalid_json",
      "out_of_order",
    ]);
    // 13 refusals in all, less the two warnings.
    expect(debugged).toHaveLength(11);

    // A new connection has heard nothing yet.
    const next = connect();
    next.deliver("{not json");
    expect(next.got).toHaveLength(1);
    expect(warned).toHaveLength(3);
  });

  it("tells a relay that floods its backlog, and keeps its session info", () => {
    const { connect, accepted, gateway } = setup();
    const relay = connect();

    // The clock stands still, so the 40 message burst is all there is.
    for (let seq = 0; seq < 100; seq += 1) {
      relay.deliver(seq === 60 ? info(seq) : frame(sessionId, seq));
    }

    expect(accepted.map((ingested) => ingested.message.seq)).toEqual([
      ...Array.from({ length: 40 }, (_, seq) => seq),
      60,
    ]);
    expect(accepted[40]?.message.type).toBe("session.info");
    expect(gateway.metrics().rejected.rate_limited).toBe(59);
    expect(relay.got.map((error) => error.payload.reason)).toEqual([
      "rate_limited",
    ]);
  });

  it("limits session info too, and a frame cannot use its budget", () => {
    const { clock, connect, accepted, gateway } = setup({
      messagesPerSecond: 0,
      burst: 0,
      sessionInfoPerSecond: 1,
      sessionInfoBurst: 2,
    });
    const relay = connect();

    relay.deliver({ ...frame(sessionId, 0), streamId: "session.info" });
    expect(accepted).toHaveLength(0);
    expect(gateway.metrics().rejected.rate_limited).toBe(1);

    // That frame used one of the two.
    for (let seq = 0; seq < 3; seq += 1) {
      relay.deliver(info(seq));
    }
    expect(accepted).toHaveLength(1);
    clock.now = 1000;
    relay.deliver(info(3));
    expect(accepted.map((ingested) => ingested.message.seq)).toEqual([0, 3]);
  });
});

describe("ingest socket close", () => {
  const log = {
    info() {},
    error() {},
    warn() {},
  } as unknown as FastifyBaseLogger;

  function fakeSocket() {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const socket = {
      on(event: string, handler: (...args: unknown[]) => void) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      close(code = 1000) {
        for (const handler of handlers.get("close") ?? []) {
          handler(code);
        }
      },
    };
    return socket as unknown as WebSocket;
  }

  it("reports a disconnect, and not a replacement of the same session", () => {
    const gateway = new IngestGateway();
    const closed: string[] = [];
    gateway.onClosed((connection) => {
      closed.push(connection.sessionId);
    });
    const first = fakeSocket();
    gateway.attach(
      first,
      { ownerUserId: "owner", deviceId: "device", sessionId: "session-a" },
      log,
    );
    first.close();
    expect(closed).toEqual(["session-a"]);

    const older = fakeSocket();
    const newer = fakeSocket();
    gateway.attach(
      older,
      { ownerUserId: "owner", deviceId: "device", sessionId: "session-b" },
      log,
    );
    gateway.attach(
      newer,
      { ownerUserId: "owner", deviceId: "device", sessionId: "session-b" },
      log,
    );
    expect(closed).toEqual(["session-a"]);
    newer.close();
    expect(closed).toEqual(["session-a", "session-b"]);
  });

  it("reports the old session when the replacement is a different one", () => {
    const gateway = new IngestGateway();
    const closed: string[] = [];
    gateway.onClosed((connection) => {
      closed.push(connection.sessionId);
    });
    const older = fakeSocket();
    const newer = fakeSocket();
    gateway.attach(
      older,
      { ownerUserId: "owner", deviceId: "device", sessionId: "old" },
      log,
    );
    gateway.attach(
      newer,
      { ownerUserId: "owner", deviceId: "device", sessionId: "new" },
      log,
    );
    expect(closed).toEqual(["old"]);
  });
});
