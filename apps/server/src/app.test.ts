import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { z } from "zod";
import { buildServer, noInputSchema } from "./app.js";
import { loadConfig } from "./config.js";
import { IngestGateway } from "./ingest.js";
import { LiveHub, type LiveSocket } from "./live.js";

const apps: Array<Awaited<ReturnType<typeof buildServer>>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(async (app) => app.close()));
});

function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    CORS_ORIGINS: "https://pit.example",
    DATABASE_URL: "postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew",
    ...overrides,
  };
}

async function createApp(
  overrides: NodeJS.ProcessEnv = {},
  logStream?: Writable,
) {
  const app = await buildServer(loadConfig(env(overrides)), { logStream });
  apps.push(app);
  return app;
}

function logLines(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}

function header(
  headers: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) {
    return typeof value[0] === "string" ? value[0] : undefined;
  }
  return typeof value === "string" ? value : undefined;
}

describe("server", () => {
  it("answers liveness and readiness", async () => {
    const app = await createApp();

    const live = await app.inject({ method: "GET", url: "/healthz" });
    const ready = await app.inject({ method: "GET", url: "/readyz" });

    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: "ok" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: "ready" });
    expect(header(live.headers, "x-request-id")).toBeTruthy();
  });

  it("reports not ready after shutdown starts, while liveness stays up", async () => {
    const app = await createApp();
    app.markNotReady();

    const live = await app.inject({ method: "GET", url: "/healthz" });
    const ready = await app.inject({ method: "GET", url: "/readyz" });

    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: "not_ready" });
  });

  it("echoes a valid x-request-id and generates one otherwise", async () => {
    const app = await createApp();

    const accepted = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { "x-request-id": "req-123" },
    });
    const rejected = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { "x-request-id": "bad id\n" },
    });

    expect(header(accepted.headers, "x-request-id")).toBe("req-123");
    expect(accepted.json()).toEqual({ status: "ok" });
    const generated = header(rejected.headers, "x-request-id");
    expect(generated).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(generated).not.toContain("bad id");
  });

  it("writes JSON logs with the request id at the configured level", async () => {
    const logs = logLines();
    const app = await createApp({ LOG_LEVEL: "warn" }, logs.stream);
    app.get("/log-probe", { schema: noInputSchema }, async (request) => {
      request.log.info("info-marker");
      request.log.warn("warn-marker");
      return { ok: true };
    });

    const response = await app.inject({
      method: "GET",
      url: "/log-probe",
      headers: { "x-request-id": "req-log" },
    });
    const records = logs
      .text()
      .split("\n")
      .filter((line) => line.length > 0)
      .map(
        (line) =>
          JSON.parse(line) as { msg?: string; reqId?: string; level?: number },
      );

    expect(response.statusCode).toBe(200);
    expect(records.every((record) => lineIsJson(record))).toBe(true);
    expect(records.some((record) => record.msg === "info-marker")).toBe(false);
    expect(records).toContainEqual(
      expect.objectContaining({
        msg: "warn-marker",
        reqId: "req-log",
        level: 40,
      }),
    );
  });

  it("hides internal error details and returns the request id", async () => {
    const logs = logLines();
    const app = await createApp({ LOG_LEVEL: "error" }, logs.stream);
    app.get("/boom", { schema: noInputSchema }, async () => {
      throw new Error("secret details");
    });

    const response = await app.inject({
      method: "GET",
      url: "/boom",
      headers: { "x-request-id": "req-boom" },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: "internal_error",
      requestId: "req-boom",
    });
    expect(response.body).not.toContain("secret details");
    expect(logs.text()).toContain("secret details");
    expect(logs.text()).toContain("req-boom");
  });

  it("returns a generic body for an unknown route", async () => {
    const app = await createApp();

    const response = await app.inject({
      method: "GET",
      url: "/missing",
      headers: { "x-request-id": "req-missing" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "request_error",
      requestId: "req-missing",
    });
  });

  it("logs client errors at info and keeps error for server failures", async () => {
    const logs = logLines();
    const app = await createApp({ LOG_LEVEL: "info" }, logs.stream);

    const response = await app.inject({
      method: "GET",
      url: "/healthz?token=sekret-value",
      headers: { "x-request-id": "req-client" },
    });
    const records = logRecords(logs.text());

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: "request_error",
      requestId: "req-client",
    });
    expect(response.body).not.toContain("sekret-value");
    expect(logs.text()).not.toContain("sekret-value");
    expect(records).toContainEqual(
      expect.objectContaining({
        msg: "request failed",
        level: 30,
        reqId: "req-client",
      }),
    );
    expect(records.some((record) => record.level === 50)).toBe(false);
  });

  it("logs a missing route without its query string", async () => {
    const logs = logLines();
    const app = await createApp({ LOG_LEVEL: "info" }, logs.stream);

    const response = await app.inject({
      method: "GET",
      url: "/missing?token=sekret-value",
      headers: { "x-request-id": "req-missing-query" },
    });
    const records = logRecords(logs.text());

    expect(response.statusCode).toBe(404);
    expect(logs.text()).not.toContain("sekret-value");
    expect(records).toContainEqual(
      expect.objectContaining({
        msg: "route not found",
        path: "/missing",
        level: 30,
        reqId: "req-missing-query",
      }),
    );
  });

  it("rejects a route that does not declare schemas", async () => {
    const app = await createApp();

    expect(() => {
      app.get("/bare", async () => ({ ok: true }));
    }).toThrow("Route GET /bare must declare params, querystring schemas");
    expect(() => {
      app.post(
        "/bare",
        {
          schema: {
            params: z.strictObject({}),
            querystring: z.strictObject({}),
          },
        },
        async () => ({ ok: true }),
      );
    }).toThrow("Route POST /bare must declare body schemas");
  });

  it("validates params, query, and body before the handler runs", async () => {
    const app = await createApp();
    const calls: string[] = [];
    app.post(
      "/samples/:id",
      {
        schema: {
          params: z.strictObject({ id: z.uuid() }),
          querystring: z.strictObject({
            limit: z.coerce.number().int().positive().max(100),
          }),
          body: z.strictObject({ name: z.string().min(1) }),
        },
      },
      async (request) => {
        const params = request.params as { id: string };
        const body = request.body as { name: string };
        calls.push(params.id);
        return { id: params.id, name: body.name };
      },
    );

    const badId = await app.inject({
      method: "POST",
      url: "/samples/not-a-uuid?limit=1",
      headers: {
        "content-type": "application/json",
        "x-request-id": "req-bad-id",
      },
      payload: { name: "wheel" },
    });
    const badQuery = await app.inject({
      method: "POST",
      url: "/samples/6f0f9c3e-7395-4420-9457-20d4429feb37?limit=0",
      headers: {
        "content-type": "application/json",
        "x-request-id": "req-bad-query",
      },
      payload: { name: "wheel" },
    });
    const badBody = await app.inject({
      method: "POST",
      url: "/samples/6f0f9c3e-7395-4420-9457-20d4429feb37?limit=2",
      headers: {
        "content-type": "application/json",
        "x-request-id": "req-bad-body",
      },
      payload: {},
    });
    const ok = await app.inject({
      method: "POST",
      url: "/samples/6f0f9c3e-7395-4420-9457-20d4429feb37?limit=2",
      headers: { "content-type": "application/json", "x-request-id": "req-ok" },
      payload: { name: "wheel" },
    });

    expect(badId.statusCode).toBe(400);
    expect(badId.json()).toEqual({
      error: "request_error",
      requestId: "req-bad-id",
    });
    expect(badId.body).not.toContain("not-a-uuid");
    expect(badQuery.statusCode).toBe(400);
    expect(badQuery.json()).toEqual({
      error: "request_error",
      requestId: "req-bad-query",
    });
    expect(badBody.statusCode).toBe(400);
    expect(badBody.json()).toEqual({
      error: "request_error",
      requestId: "req-bad-body",
    });
    expect(calls).toEqual(["6f0f9c3e-7395-4420-9457-20d4429feb37"]);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      id: "6f0f9c3e-7395-4420-9457-20d4429feb37",
      name: "wheel",
    });
  });

  it("allows only listed origins and does not reflect others when credentials are enabled", async () => {
    const app = await createApp({
      NODE_ENV: "development",
      CORS_ORIGINS: "https://pit.example",
    });

    const allowed = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { origin: "https://pit.example", "x-request-id": "req-cors" },
    });
    const evil = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { origin: "https://evil.example" },
    });
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/healthz",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "GET",
      },
    });

    expect(header(allowed.headers, "access-control-allow-origin")).toBe(
      "https://pit.example",
    );
    expect(header(allowed.headers, "access-control-allow-credentials")).toBe(
      "true",
    );
    expect(header(allowed.headers, "x-request-id")).toBe("req-cors");
    expect(header(evil.headers, "access-control-allow-origin")).toBeUndefined();
    expect(
      header(evil.headers, "access-control-allow-credentials"),
    ).toBeUndefined();
    expect(JSON.stringify(evil.headers)).not.toContain("evil.example");
    expect(
      header(preflight.headers, "access-control-allow-origin"),
    ).toBeUndefined();
    expect(
      header(preflight.headers, "access-control-allow-credentials"),
    ).toBeUndefined();
  });

  it("rejects every cross-origin request when the allowlist is empty", async () => {
    const app = await createApp({ CORS_ORIGINS: "" });

    const response = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { origin: "https://pit.example" },
    });

    expect(
      header(response.headers, "access-control-allow-origin"),
    ).toBeUndefined();
    expect(
      header(response.headers, "access-control-allow-credentials"),
    ).toBeUndefined();
  });
});

function logRecords(
  text: string,
): Array<{ msg?: string; level?: number; reqId?: string; path?: string }> {
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map(
      (line) =>
        JSON.parse(line) as {
          msg?: string;
          level?: number;
          reqId?: string;
          path?: string;
        },
    );
}

function lineIsJson(record: { level?: number }): boolean {
  return typeof record.level === "number";
}

describe("client address behind a proxy", () => {
  /**
   * 13 joins with a code that is malformed, so no database is needed. Joining
   * allows 10 tries a minute per client address.
   */
  async function join13(
    trustProxy: string,
    peer: string,
    forwardedFor: (attempt: number) => string,
  ) {
    const app = await createApp({ TRUST_PROXY: trustProxy });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 13; attempt += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/share/live-ticket",
        remoteAddress: peer,
        headers: { "x-forwarded-for": forwardedFor(attempt) },
        payload: { code: "x" },
      });
      statuses.push(response.statusCode);
    }
    return {
      refused: statuses.filter((status) => status === 429).length,
      served: statuses.filter((status) => status === 404).length,
    };
  }

  const eachItsOwn = (attempt: number) => `198.51.100.${attempt + 1}`;
  const limited = { served: 10, refused: 3 };
  const separate = { served: 13, refused: 0 };

  it("ignores X-Forwarded-For when no proxy is trusted", async () => {
    expect(await join13("", "10.0.0.5", eachItsOwn)).toEqual(limited);
  });

  it("gives each client behind a trusted proxy its own limit", async () => {
    expect(await join13("10.0.0.0/8", "10.0.0.5", eachItsOwn)).toEqual(
      separate,
    );
    expect(await join13("1", "10.0.0.5", eachItsOwn)).toEqual(separate);
  });

  it("ignores the header from a peer that is not the trusted proxy", async () => {
    expect(await join13("10.0.0.0/8", "203.0.113.9", eachItsOwn)).toEqual(
      limited,
    );
    // A hop count names no address, so a public peer is never the proxy.
    expect(await join13("1", "203.0.113.9", eachItsOwn)).toEqual(limited);
  });

  it("ignores addresses a client puts in front of its own", async () => {
    const spoofed = (attempt: number) => `${eachItsOwn(attempt)}, 203.0.113.77`;
    expect(await join13("10.0.0.0/8", "10.0.0.5", spoofed)).toEqual(limited);
    expect(await join13("1", "10.0.0.5", spoofed)).toEqual(limited);
  });
});

describe("live strategy wiring", () => {
  const canonical = JSON.parse(
    readFileSync(
      new URL(
        "../../../packages/protocol/fixtures/canonical.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as Record<string, { payload: Record<string, unknown> }>;

  const silentLog = {
    info() {},
    debug() {},
    warn() {},
    error() {},
  } as unknown as FastifyBaseLogger;

  /** Enough of a `ws` socket for the gateway. */
  class FakeRelaySocket extends EventEmitter {
    send(): void {}
    close(code = 1000): void {
      this.emit("close", code);
    }
    deliver(message: unknown): void {
      this.emit("message", Buffer.from(JSON.stringify(message)), false);
    }
  }

  class Viewer implements LiveSocket {
    readyState = 1;
    bufferedAmount = 0;
    readonly sent: Array<{ type: string; streamId: string; payload: unknown }> =
      [];
    send(data: string): void {
      this.sent.push(JSON.parse(data));
    }
    close(): void {
      this.readyState = 3;
    }
    on(): this {
      return this;
    }
  }

  let tick = 0;
  function relayMessage(
    key: "sessionInfo" | "relayRawFrame",
    sessionId: string,
    seq: number,
  ) {
    const message = { ...canonical[key], sessionId, seq, streamId: "relay" };
    if (key === "relayRawFrame") {
      // A frame of a new sim tick: a repeated tick gets no recommendation.
      tick += 1;
      message.payload = { ...message.payload, SessionTick: tick };
    }
    return message;
  }

  it("turns relay frames into strategy recommendations for the session's viewers", async () => {
    const gateway = new IngestGateway();
    const hub = new LiveHub();
    const app = await buildServer(loadConfig(env()), {
      ingestGateway: gateway,
      liveHub: hub,
    });
    apps.push(app);

    const sessionId = "session-wiring";
    const viewer = new Viewer();
    hub.attach(viewer, { userId: "user-1", sessionId }, silentLog);
    const connection = {
      ownerUserId: "user-1",
      deviceId: "device-1",
      sessionId,
    };

    const relay = new FakeRelaySocket();
    gateway.attach(relay as unknown as WebSocket, connection, silentLog);
    relay.deliver(relayMessage("sessionInfo", sessionId, 0));
    relay.deliver(relayMessage("relayRawFrame", sessionId, 1));

    await vi.waitFor(() =>
      expect(viewer.sent.map((sent) => sent.type)).toContain(
        "strategy.recommendation",
      ),
    );
    const first = viewer.sent.find(
      (sent) => sent.type === "strategy.recommendation",
    );
    // One frame is not a green lap: nothing to plan on yet.
    expect(first?.payload).toMatchObject({
      fuel: { status: "insufficient_data", litersPerLap: null },
      tires: null,
      pitWindow: null,
    });
  });

  it("shows the new session info of a relay that restarts its stream at 0", async () => {
    const gateway = new IngestGateway();
    const hub = new LiveHub();
    const app = await buildServer(loadConfig(env()), {
      ingestGateway: gateway,
      liveHub: hub,
    });
    apps.push(app);
    const sessionId = "session-restart";
    const watch = () => {
      const viewer = new Viewer();
      hub.attach(viewer, { userId: "user-1", sessionId }, silentLog);
      return viewer;
    };
    const names = (viewer: Viewer) =>
      viewer.sent
        .filter((sent) => sent.type === "session.info")
        .map(
          (sent) =>
            (sent.payload as { session: { name: string } }).session.name,
        );
    const connectAndSend = (name: string) => {
      const relay = new FakeRelaySocket();
      gateway.attach(
        relay as unknown as WebSocket,
        { ownerUserId: "user-1", deviceId: "device-1", sessionId },
        silentLog,
      );
      const base = relayMessage("sessionInfo", sessionId, 0);
      const session = { ...(base.payload?.session as object), name };
      relay.deliver({ ...base, payload: { ...base.payload, session } });
    };

    const viewer = watch();
    connectAndSend("PRACTICE");
    connectAndSend("RACE");

    expect(names(viewer)).toEqual(["PRACTICE", "RACE"]);
    expect(names(watch())).toEqual(["RACE"]);
  });

  it("keeps a quiet relay's session info for a viewer who comes much later", async () => {
    const clock = { now: 0 };
    const gateway = new IngestGateway();
    const hub = new LiveHub(undefined, () => clock.now);
    const app = await buildServer(loadConfig(env()), {
      ingestGateway: gateway,
      liveHub: hub,
    });
    apps.push(app);
    const sessionId = "session-quiet";
    const relay = new FakeRelaySocket();
    gateway.attach(
      relay as unknown as WebSocket,
      { ownerUserId: "user-1", deviceId: "device-1", sessionId },
      silentLog,
    );
    relay.deliver(relayMessage("sessionInfo", sessionId, 0));

    clock.now = 16 * 60_000;
    const viewer = new Viewer();
    hub.attach(viewer, { userId: "user-1", sessionId }, silentLog);
    // And that the track's outline is not known yet.
    expect(viewer.sent.map((sent) => sent.type)).toEqual([
      "session.info",
      "track.outline",
    ]);
  });

  /** Timers that only fire when a test says so. */
  class ManualTimers {
    private next = 0;
    readonly pending = new Map<number, () => void>();
    set = (fn: () => void): number => {
      this.next += 1;
      this.pending.set(this.next, fn);
      return this.next;
    };
    clear = (handle: unknown): void => {
      this.pending.delete(handle as number);
    };
    runAll(): void {
      const due = [...this.pending.values()];
      this.pending.clear();
      for (const fn of due) {
        fn();
      }
    }
  }

  async function strategyServer() {
    const gateway = new IngestGateway();
    const hub = new LiveHub();
    const timers = new ManualTimers();
    const published: Array<{ streamId: string; seq: number }> = [];
    const publish = hub.publish.bind(hub);
    vi.spyOn(hub, "publish").mockImplementation((message) => {
      if (message.type === "strategy.recommendation") {
        published.push({ streamId: message.streamId, seq: message.seq });
      }
      return publish(message);
    });
    const app = await buildServer(loadConfig(env()), {
      ingestGateway: gateway,
      liveHub: hub,
      strategy: { timers },
    });
    apps.push(app);
    return { gateway, timers, published };
  }

  it("keeps the session's tracker through a relay reconnect within the grace (EVA-72)", async () => {
    const { gateway, timers, published } = await strategyServer();
    const sessionId = "session-reconnect";
    const connection = {
      ownerUserId: "user-1",
      deviceId: "device-1",
      sessionId,
    };

    const first = new FakeRelaySocket();
    gateway.attach(first as unknown as WebSocket, connection, silentLog);
    first.deliver(relayMessage("sessionInfo", sessionId, 0));
    first.deliver(relayMessage("relayRawFrame", sessionId, 1));
    first.close();
    expect(timers.pending.size).toBe(1);

    // The relay comes back before the grace ends: same stream, seq goes on.
    const second = new FakeRelaySocket();
    gateway.attach(second as unknown as WebSocket, connection, silentLog);
    second.deliver(relayMessage("relayRawFrame", sessionId, 1));
    timers.runAll();
    second.deliver(relayMessage("relayRawFrame", sessionId, 2));
    const stream = published[0]?.streamId;
    expect(published).toEqual([
      { streamId: stream, seq: 0 },
      { streamId: stream, seq: 1 },
      { streamId: stream, seq: 2 },
    ]);

    // Gone for the whole grace: the tracker is released, and a later relay
    // starts a new stream.
    second.close();
    timers.runAll();
    const third = new FakeRelaySocket();
    gateway.attach(third as unknown as WebSocket, connection, silentLog);
    third.deliver(relayMessage("relayRawFrame", sessionId, 1));
    expect(published[3]?.seq).toBe(0);
    expect(published[3]?.streamId).not.toBe(stream);
  });

  it("never releases a session another relay connection still streams (EVA-72)", async () => {
    const { gateway, timers, published } = await strategyServer();
    const sessionId = "session-two-relays";
    const old = new FakeRelaySocket();
    const fresh = new FakeRelaySocket();
    gateway.attach(
      old as unknown as WebSocket,
      { ownerUserId: "user-1", deviceId: "device-1", sessionId },
      silentLog,
    );
    old.deliver(relayMessage("relayRawFrame", sessionId, 1));
    // A second device opens before the first one's close event.
    gateway.attach(
      fresh as unknown as WebSocket,
      { ownerUserId: "user-1", deviceId: "device-2", sessionId },
      silentLog,
    );
    old.close();
    timers.runAll();
    fresh.deliver(relayMessage("relayRawFrame", sessionId, 1));
    expect(published.map((message) => message.seq)).toEqual([0, 1]);
    expect(published[1]?.streamId).toBe(published[0]?.streamId);
  });
});
