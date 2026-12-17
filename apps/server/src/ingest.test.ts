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
  ADR_UPSTREAM_SEND_HZ,
  DEFAULT_INGEST_LIMITS,
  INGEST_CLOSE,
  type IngestedMessage,
  IngestGateway,
  type IngestLimits,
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
