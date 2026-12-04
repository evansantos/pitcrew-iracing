import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer, noInputSchema } from "./app.js";
import { loadConfig } from "./config.js";
import { closeServer, installShutdown } from "./shutdown.js";

const apps: Array<Awaited<ReturnType<typeof buildServer>>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(async (app) => app.close()));
});

async function createApp() {
  const app = await buildServer(
    loadConfig({
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      LOG_LEVEL: "silent",
    }),
  );
  apps.push(app);
  return app;
}

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      url,
      { agent: false, headers: { connection: "close" } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
  });
}

function addedListener(
  signal: NodeJS.Signals,
  before: ReadonlySet<NodeJS.SignalsListener>,
) {
  const added = process
    .listeners(signal)
    .filter((listener) => !before.has(listener));
  const listener = added[0];
  if (listener === undefined) {
    throw new Error(`missing ${signal} listener`);
  }
  return listener;
}

describe("shutdown", () => {
  it("drains an in-flight request before close resolves", async () => {
    const app = await createApp();
    let started = false;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.get("/slow", { schema: noInputSchema }, async () => {
      started = true;
      await gate;
      return { ok: true };
    });

    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a TCP address");
    }
    const pending = httpGet(`http://127.0.0.1:${address.port}/slow`);
    try {
      const deadline = Date.now() + 1000;
      while (!started) {
        if (Date.now() > deadline) {
          throw new Error("in-flight request did not reach the handler");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      app.markNotReady();
      const ready = await httpGet(`http://127.0.0.1:${address.port}/readyz`);
      const live = await httpGet(`http://127.0.0.1:${address.port}/healthz`);
      expect(ready.status).toBe(503);
      expect(live.status).toBe(200);

      let closed = false;
      const closing = closeServer(app).then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(closed).toBe(false);

      release();
      const response = await pending;
      await closing;

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ ok: true });
      expect(closed).toBe(true);
    } finally {
      release();
    }
  });

  it.each(["SIGTERM", "SIGINT"] as const)(
    "closes on %s and does not exit the process itself",
    async (signal) => {
      const app = await createApp();
      const beforeTerm = new Set(process.listeners("SIGTERM"));
      const beforeInt = new Set(process.listeners("SIGINT"));
      const exits: number[] = [];
      installShutdown(app, (code) => {
        exits.push(code);
      });
      const listener = addedListener(
        signal,
        signal === "SIGTERM" ? beforeTerm : beforeInt,
      );

      listener(signal);
      await vi.waitFor(() => expect(exits).toEqual([0]));

      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm.size);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt.size);
    },
  );
});
