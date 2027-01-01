import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import { deflateRawSync, gunzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { buildServer } from "./app.js";
import { type AuthVerifier, InvalidTokenError } from "./auth.js";
import { loadConfig } from "./config.js";
import type { AppDatabase } from "./db/client.js";
import {
  createPairingCode,
  createSession,
  createUser,
  redeemPairingCode,
} from "./db/records.js";
import { startTestDatabase } from "./db/test-database.js";
import { INGEST_CLOSE, IngestGateway } from "./ingest.js";
import { LiveHub, type LiveMessage } from "./live.js";
import { MemoryObjectStore } from "./object-store.js";
import { installShutdown } from "./shutdown.js";

/** Runs between a relay's checks and its socket being attached. */
const relayChecks = vi.hoisted(() => ({
  passed: null as (() => Promise<void>) | null,
}));

vi.mock("./db/records.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./db/records.js")>();
  return {
    ...real,
    canRelayPublishToSession: async (
      ...args: Parameters<typeof real.canRelayPublishToSession>
    ) => {
      const allowed = await real.canRelayPublishToSession(...args);
      await relayChecks.passed?.();
      return allowed;
    },
  };
});

const verifier: AuthVerifier = {
  async verify(token) {
    if (!token.startsWith("user.")) {
      throw new InvalidTokenError("not a test token");
    }
    return { subject: token.slice("user.".length) };
  },
};

const fixtures = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/protocol/fixtures/canonical.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Record<string, Record<string, unknown>>;

const PERMESSAGE_DEFLATE = {
  "sec-websocket-extensions": "permessage-deflate; client_max_window_bits",
};

/** One masked WebSocket text frame. The mask is zero, so the data is as is. */
function textFrame(data: Buffer, compressed = false): Buffer {
  const header = Buffer.alloc(8);
  header[0] = 0x81 | (compressed ? 0x40 : 0);
  header[1] = 0x80 | 126;
  header.writeUInt16BE(data.length, 2);
  return Buffer.concat([header, data]);
}

/**
 * A WebSocket peer over bare TCP. It never answers a ping or a close, like a
 * phone that lost its network, and counts the bytes it is sent.
 */
class DarkClient {
  bytes = 0;
  closed = false;
  private constructor(
    readonly socket: net.Socket,
    readonly accepted: string,
  ) {
    socket.on("data", (chunk) => {
      this.bytes += chunk.length;
      this.last = chunk;
    });
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("error", () => {});
  }
  last: Buffer = Buffer.alloc(0);

  static open(port: number, path: string, headers: Record<string, string>) {
    return new Promise<DarkClient>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1");
      const lines = Object.entries({
        host: "127.0.0.1",
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        ...headers,
      }).map(([name, value]) => `${name}: ${value}`);
      socket.write(`GET ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      socket.once("error", reject);
      socket.once("data", (chunk) => {
        const text = chunk.toString("latin1");
        if (text.startsWith("HTTP/1.1 101")) {
          resolve(new DarkClient(socket, text));
        } else {
          reject(new Error(text));
        }
      });
    });
  }

  send(message: unknown): void {
    this.socket.write(textFrame(Buffer.from(JSON.stringify(message))));
  }
}

// Generous next to what is measured: heartbeats of 700 ms and a close timeout
// of 1.5 s, against 30 s without it.
vi.setConfig({ testTimeout: 20_000 });

describe("sockets that go wrong", () => {
  let database: AppDatabase;
  let closeDatabase: () => Promise<void> = async () => {};
  const apps: FastifyInstance[] = [];
  const clients: DarkClient[] = [];
  const healthy: WebSocket[] = [];

  beforeAll(async () => {
    const test = await startTestDatabase();
    database = test.db;
    closeDatabase = test.close;
  }, 120_000);

  afterEach(async () => {
    relayChecks.passed = null;
    for (const client of clients.splice(0)) {
      client.socket.destroy();
    }
    for (const socket of healthy.splice(0)) {
      socket.close();
    }
    await Promise.all(apps.splice(0).map(async (app) => app.close()));
  });

  afterAll(async () => {
    await closeDatabase();
  });

  async function serve(
    heartbeatMs?: number,
    beforeListen: (app: FastifyInstance) => void = () => {},
  ) {
    const gateway = new IngestGateway();
    const hub = new LiveHub();
    const store = new MemoryObjectStore();
    const app = await buildServer(
      loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
      }),
      {
        database,
        verifier,
        ingestGateway: gateway,
        liveHub: hub,
        objectStore: store,
        ...(heartbeatMs === undefined ? {} : { heartbeatMs }),
      },
    );
    apps.push(app);
    beforeListen(app);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a TCP address");
    }
    return { app, gateway, hub, store, port: address.port };
  }

  let users = 0;

  async function pairedRelay() {
    users += 1;
    const user = await createUser(database, `user_connections_${users}`);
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
      userToken: `user.${user.clerkSubject}`,
      deviceId: paired.device.id,
      token: paired.token,
      sessionId: session.id,
    };
  }

  type Relay = Awaited<ReturnType<typeof pairedRelay>>;

  async function openRelay(
    port: number,
    relay: Relay,
    headers: Record<string, string> = {},
  ) {
    const client = await DarkClient.open(
      port,
      `/relay/ingest?sessionId=${relay.sessionId}`,
      { authorization: `Bearer ${relay.token}`, ...headers },
    );
    clients.push(client);
    return client;
  }

  async function livePath(app: FastifyInstance, relay: Relay) {
    const response = await app.inject({
      method: "POST",
      url: `/api/sessions/${relay.sessionId}/live-ticket`,
      headers: { authorization: `Bearer ${relay.userToken}` },
    });
    return `/live?ticket=${response.json<{ ticket: string }>().ticket}`;
  }

  async function openViewer(
    server: { app: FastifyInstance; port: number },
    relay: Relay,
    headers: Record<string, string> = {},
  ) {
    const path = await livePath(server.app, relay);
    const client = await DarkClient.open(server.port, path, headers);
    clients.push(client);
    return client;
  }

  async function revoke(app: FastifyInstance, relay: Relay) {
    const response = await app.inject({
      method: "DELETE",
      url: `/api/relay/devices/${relay.deviceId}`,
      headers: { authorization: `Bearer ${relay.userToken}` },
    });
    expect(response.statusCode).toBe(204);
  }

  const relayMessage = (
    key: "sessionInfo" | "relayRawFrame",
    relay: Relay,
    seq: number,
  ) => ({
    ...fixtures[key],
    streamId: "relay",
    sessionId: relay.sessionId,
    seq,
  });

  it("drops a relay and a viewer that stop answering, and keeps one that does", async () => {
    const server = await serve(700);
    const { app, gateway, hub } = server;
    const relay = await pairedRelay();
    await openRelay(server.port, relay);
    await openViewer(server, relay);
    // Node's client answers pings by itself.
    const alive = new WebSocket(
      `ws://127.0.0.1:${server.port}${await livePath(app, relay)}`,
    );
    healthy.push(alive);
    await new Promise((resolve) => {
      alive.onopen = resolve;
    });
    expect(gateway.metrics().openConnections).toBe(1);
    expect(hub.viewerCount(relay.sessionId)).toBe(2);

    await vi.waitFor(
      () => {
        expect(gateway.metrics().openConnections).toBe(0);
        expect(hub.viewerCount(relay.sessionId)).toBe(1);
      },
      { timeout: 12_000 },
    );
    // Several more heartbeats leave the healthy one alone.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(alive.readyState).toBe(WebSocket.OPEN);
    expect(hub.viewerCount(relay.sessionId)).toBe(1);
  });

  it("shuts down cleanly around a dark relay and viewer, with every frame stored", async () => {
    const before = new Set(process.listeners("SIGTERM"));
    const exits: number[] = [];
    const server = await serve(undefined, (app) => {
      installShutdown(app, (code) => exits.push(code));
    });
    const { gateway, store } = server;
    const relay = await pairedRelay();
    const client = await openRelay(server.port, relay);
    await openViewer(server, relay);
    client.send(relayMessage("sessionInfo", relay, 0));
    for (let seq = 1; seq <= 10; seq += 1) {
      client.send(relayMessage("relayRawFrame", relay, seq));
    }
    await vi.waitFor(() => expect(gateway.metrics().accepted).toBe(11));

    const onTerm = process
      .listeners("SIGTERM")
      .find((listener) => !before.has(listener));
    const startedAt = Date.now();
    onTerm?.("SIGTERM");
    await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 12_000 });

    expect(Date.now() - startedAt).toBeLessThan(7_000);
    const stored = [...store.objects]
      .filter(([key]) => key.includes("/chunks/"))
      .flatMap(([, body]) => gunzipSync(body).toString().trim().split("\n"))
      .map((line) => (JSON.parse(line) as { seq: number }).seq);
    expect(stored.toSorted((a, b) => a - b)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  it("destroys a revoked relay that ignores the close, and takes nothing more from it", async () => {
    const { app, gateway, port } = await serve();
    const relay = await pairedRelay();
    const client = await openRelay(port, relay);

    await revoke(app, relay);
    client.send(relayMessage("relayRawFrame", relay, 0));

    await vi.waitFor(() => expect(client.closed).toBe(true), {
      timeout: 12_000,
    });
    expect(gateway.metrics().accepted).toBe(0);
  });

  it("closes a relay that was revoked while it was connecting", async () => {
    const { app, gateway, port } = await serve();
    const relay = await pairedRelay();
    relayChecks.passed = () => revoke(app, relay);

    const client = await openRelay(port, relay);

    await vi.waitFor(
      () => {
        expect(gateway.connectionFor(relay.deviceId)).toBeNull();
        // A close frame's code is its first two payload bytes.
        expect(client.last[0]).toBe(0x88);
        expect(client.last.readUInt16BE(2)).toBe(INGEST_CLOSE.revoked);
      },
      { timeout: 5_000 },
    );
  });

  it("refuses a small compressed message that unpacks past the size limit", async () => {
    const { gateway, port } = await serve();
    const relay = await pairedRelay();
    const client = await openRelay(port, relay, PERMESSAGE_DEFLATE);
    expect(client.accepted).toContain("permessage-deflate");

    const compressed = deflateRawSync(
      JSON.stringify(relayMessage("relayRawFrame", relay, 0)),
      { finishFlush: 2 },
    );
    client.socket.write(textFrame(compressed.subarray(0, -4), true));
    await vi.waitFor(() => expect(gateway.metrics().accepted).toBe(1));

    const bomb = deflateRawSync(Buffer.alloc(1024 * 1024, "a"), {
      finishFlush: 2,
    }).subarray(0, -4);
    expect(bomb.length).toBeLessThan(2048);
    client.socket.write(textFrame(bomb, true));

    await vi.waitFor(
      () => expect(gateway.metrics().rejected.oversized).toBe(1),
      { timeout: 5_000 },
    );
    await vi.waitFor(() => expect(client.closed).toBe(true), {
      timeout: 12_000,
    });
  });

  /** A field of 60 cars whose gaps all move a little on every message. */
  function sixtyCars(sessionId: string, seq: number): LiveMessage {
    const base = fixtures.strategy as { payload: object };
    const rivals = Array.from({ length: 60 }, (_, i) => ({
      carIdx: i + 1,
      carClass: "GT3",
      carNumber: String(i + 1),
      label: `#${i + 1}`,
      overallPosition: i + 1,
      classPosition: i + 1,
      lapCountSource: "sdk",
      gapToClassLeaderS: i * 1.7231 + Math.sin(seq + i) / 7,
      intervalToCarAheadS: 1.7231 + Math.cos(seq * i) / 9,
      lapsToClassLeader: 0,
      recentPaceS: 104.2 + i * 0.0731,
      pit: {
        stops: 1,
        lastStopLap: 12,
        inPitLane: false,
        lastPitLaneTimeS: 41.3 + i * 0.0173,
        stintLaps: 7,
      },
      gapToPlayerS: 30 - i * 1.7231 + Math.sin(seq * 3 + i) / 7,
      lapsAheadOfPlayer: 0,
      lapsBehindPlayer: 0,
      gapTrend: { trend: "stable", rateSPerLap: Math.sin(i) / 11 },
      consent: false,
      displayName: null,
    }));
    return {
      ...base,
      streamId: "engine",
      sessionId,
      seq,
      payload: {
        ...base.payload,
        rivals: {
          status: "ok",
          playerClass: "GT3",
          player: null,
          rivals,
          pitLoss: null,
          degradation: null,
          undercut: {
            status: "insufficient_data",
            reason: "no_gap",
            targetCarIdx: null,
          },
          overcut: {
            status: "insufficient_data",
            reason: "no_gap",
            targetCarIdx: null,
          },
        },
      },
    } as unknown as LiveMessage;
  }

  it("sends a 60-car strategy stream in under a quarter of its size", async () => {
    const server = await serve();
    const relay = await pairedRelay();
    const phone = await openViewer(server, relay, PERMESSAGE_DEFLATE);
    const plain = await openViewer(server, relay);

    const messages = 15;
    for (let seq = 0; seq < messages; seq += 1) {
      server.hub.publish(sixtyCars(relay.sessionId, seq));
      // Slower than sendHz, so none is replaced by the next.
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    const raw = JSON.stringify(sixtyCars(relay.sessionId, 0)).length;
    expect(raw).toBeGreaterThan(25_000);

    // A client that does not offer compression still gets every byte.
    await vi.waitFor(
      () => expect(plain.bytes).toBeGreaterThan(messages * raw * 0.9),
      { timeout: 5_000 },
    );
    expect(phone.bytes).toBeGreaterThan(0);
    expect(phone.bytes).toBeLessThan(plain.bytes / 4);
  });
});
