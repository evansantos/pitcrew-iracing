import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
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
import { INGEST_CLOSE } from "./ingest.js";
import { MemoryObjectStore } from "./object-store.js";

const APP_ORIGIN = "https://app.pitcrew.test";

const testVerifier: AuthVerifier = {
  async verify(token) {
    if (!token.startsWith("user.")) {
      throw new InvalidTokenError("not a test token");
    }
    return { subject: token.slice("user.".length) };
  },
};

const canonical = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/protocol/fixtures/canonical.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  sessionInfo: { payload: Record<string, unknown> };
  relayRawFrame: { payload: Record<string, unknown> };
};

interface Received {
  type: string;
  sessionId: string;
  payload: { session?: { type?: string } };
}

/** injectWS has no socket address, which the rate limiter keys on. */
function upgrade(headers: Record<string, string> = {}) {
  return { headers, socket: { remoteAddress: "127.0.0.1" } } as never;
}

/** The app with real relay and viewer sockets, from practice into the race. */
describe("live view, share links and deletion follow the recording", () => {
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

  let subjects = 0;

  async function rig() {
    subjects += 1;
    const subject = `user_follow_${subjects}`;
    const user = await createUser(database, subject);
    const { code } = await createPairingCode(database, user.id);
    const paired = await redeemPairingCode(database, { code, label: "Rig" });
    if (paired === null) {
      throw new Error("pairing failed");
    }
    const store = new MemoryObjectStore();
    const app = await buildServer(
      loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
        CORS_ORIGINS: APP_ORIGIN,
      }),
      {
        database,
        verifier: testVerifier,
        objectStore: store,
        apiRateLimit: { max: 10_000, timeWindow: 60_000 },
        shareJoinRateLimit: { max: 10_000, timeWindow: 60_000 },
      },
    );
    apps.push(app);
    await app.ready();

    const api = async (method: "GET" | "POST" | "DELETE", url: string) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer user.${subject}` },
      });

    async function relaySession(sessionType = "practice") {
      const session = await createSession(database, {
        ownerUserId: user.id,
        relayDeviceId: paired?.device.id ?? null,
        trackName: "Spa",
        carName: "GT3",
        sessionType,
        startedAt: new Date(),
        recordingObjectKey: null,
      });
      return session.id;
    }

    async function relay(sessionId: string) {
      const socket = await app.injectWS(
        `/relay/ingest?sessionId=${sessionId}`,
        upgrade({ authorization: `Bearer ${paired?.token}` }),
      );
      sockets.push(socket);
      const closed = new Promise<number>((resolve) => {
        socket.once("close", (code) => resolve(code));
      });
      let seq = 0;
      const send = (type: string, payload: unknown) => {
        socket.send(
          JSON.stringify({
            version: 1,
            type,
            streamId: "relay",
            sessionId,
            seq,
            sentAt: new Date().toISOString(),
            payload,
          }),
        );
        seq += 1;
      };
      return {
        socket,
        closed,
        send,
        info(num: number, type: string) {
          send("session.info", {
            ...canonical.sessionInfo.payload,
            session: {
              num,
              type,
              name: type.toUpperCase(),
              laps: 30,
              timeSeconds: null,
            },
          });
        },
        frame(num: number, lap: number, time: number) {
          send("relay.raw_frame", {
            ...canonical.relayRawFrame.payload,
            SessionNum: num,
            Lap: lap,
            SessionTime: time,
          });
        },
      };
    }

    async function watch(url: string, body?: object) {
      const ticket = await app.inject({
        method: "POST",
        url,
        ...(body === undefined
          ? { headers: { authorization: `Bearer user.${subject}` } }
          : { payload: body }),
      });
      if (ticket.statusCode !== 201) {
        return { status: ticket.statusCode, received: [] as Received[] };
      }
      const received: Received[] = [];
      const socket = await app.injectWS(
        `/live?ticket=${ticket.json().ticket}`,
        upgrade(),
        {
          onInit(ws) {
            ws.on("message", (data) => {
              received.push(JSON.parse(String(data)));
            });
          },
        },
      );
      sockets.push(socket);
      return { status: 201, received };
    }

    async function openSession(type: string) {
      return waitFor(async () => {
        const list = (await api("GET", "/api/sessions")).json().sessions as {
          id: string;
          sessionType: string;
          endedAt: string | null;
        }[];
        const open = list.filter((session) => session.endedAt === null);
        return open.length === 1 && open[0]?.sessionType === type
          ? open[0].id
          : null;
      });
    }

    return { app, api, store, relaySession, relay, watch, openSession };
  }

  async function waitFor<T>(check: () => Promise<T | null>): Promise<T> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const value = await check();
      if (value !== null) {
        return value;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("timed out");
  }

  const plans = (received: Received[]) =>
    received.filter((message) => message.type === "strategy.recommendation");

  it("streams the race to the open session after practice", async () => {
    const test = await rig();
    const relaySession = await test.relaySession();
    const relay = await test.relay(relaySession);
    relay.info(0, "practice");
    relay.frame(0, 1, 10);
    await test.openSession("practice");
    const early = await test.watch(`/api/sessions/${relaySession}/live-ticket`);

    relay.info(2, "race");
    relay.frame(2, 1, 5);
    const race = await test.openSession("race");
    expect(race).not.toBe(relaySession);

    const viewer = await test.watch(`/api/sessions/${race}/live-ticket`);
    relay.frame(2, 1, 6);
    await waitFor(async () =>
      plans(viewer.received).length > 0 ? true : null,
    );
    // The web client drops messages for any session but the one it opened.
    expect(
      new Set(viewer.received.map((message) => message.sessionId)),
    ).toEqual(new Set([race]));
    expect(viewer.received[0]?.payload.session?.type).toBe("race");

    // A page opened in practice keeps working, under its own id.
    const before = early.received.length;
    relay.frame(2, 1, 7);
    await waitFor(async () => (early.received.length > before ? true : null));
    expect(new Set(early.received.map((message) => message.sessionId))).toEqual(
      new Set([relaySession]),
    );
  });

  it("keeps a share code working from practice into the race", async () => {
    const test = await rig();
    const relaySession = await test.relaySession();
    const relay = await test.relay(relaySession);
    relay.info(0, "practice");
    relay.frame(0, 1, 10);
    await test.openSession("practice");
    const link = (
      await test.api("POST", `/api/sessions/${relaySession}/share-links`)
    ).json();

    relay.info(1, "qualify");
    relay.frame(1, 1, 5);
    await test.openSession("qualify");
    relay.info(2, "race");
    relay.frame(2, 1, 5);
    const race = await test.openSession("race");

    const spectator = await waitFor(async () => {
      const joined = await test.watch("/share/live-ticket", {
        code: link.code,
      });
      return joined.status === 201 ? joined : null;
    });
    relay.frame(2, 1, 6);
    await waitFor(async () =>
      plans(spectator.received).length > 0 ? true : null,
    );
    expect(spectator.received[0]?.payload.session?.type).toBe("race");

    // The owner sees the link on the race, and from the page left open.
    for (const id of [race, relaySession]) {
      const listed = (
        await test.api("GET", `/api/sessions/${id}/share-links`)
      ).json();
      expect(listed.links.map((entry: { id: string }) => entry.id)).toEqual([
        link.id,
      ]);
    }
    const more = await test.api(
      "POST",
      `/api/sessions/${relaySession}/share-links`,
    );
    expect(more.statusCode).toBe(201);
    expect(more.json().sessionId).toBe(race);
  });

  it("reaches a viewer who opened the recording before the relay came back", async () => {
    const test = await rig();
    const first = await test.relaySession("race");
    const before = await test.relay(first);
    before.info(2, "race");
    before.frame(2, 5, 500);
    const race = await test.openSession("race");
    before.socket.close();
    await before.closed;

    const viewer = await test.watch(`/api/sessions/${race}/live-ticket`);
    // A restarted relay asks for a new session and reuses the open recording.
    const second = await test.relaySession("race");
    const after = await test.relay(second);
    const seen = viewer.received.length;
    after.info(2, "race");
    after.frame(2, 5, 510);
    await waitFor(async () => (viewer.received.length > seen ? true : null));
    after.frame(2, 5, 511);
    await waitFor(async () =>
      plans(viewer.received).length > 1 ? true : null,
    );
    expect(
      new Set(viewer.received.map((message) => message.sessionId)),
    ).toEqual(new Set([race]));
  });

  it("stops the relay and leaves no objects when a live session is deleted", async () => {
    const test = await rig();
    const relaySession = await test.relaySession();
    const relay = await test.relay(relaySession);
    relay.info(0, "practice");
    relay.frame(0, 1, 10);
    await test.openSession("practice");
    relay.info(2, "race");
    const race = await test.openSession("race");
    // Enough frames for at least one uploaded chunk and an open one.
    for (let index = 0; index < 60; index += 1) {
      relay.frame(2, 1, 5 + index / 20);
      await new Promise((resolve) => setTimeout(resolve, 26));
    }
    const mine = () =>
      [...test.store.objects.keys()].filter((key) => key.includes(race));
    expect(mine().length).toBeGreaterThan(0);

    const deleted = await test.api("DELETE", `/api/sessions/${race}`);
    expect(deleted.statusCode).toBe(204);
    relay.frame(2, 1, 9);
    expect(await relay.closed).toBe(INGEST_CLOSE.sessionDeleted);
    await test.app.close();
    expect(mine()).toEqual([]);
  }, 20_000);

  it("records a session whose track layout and car class are blank", async () => {
    const test = await rig();
    const relaySession = await test.relaySession("race");
    const relay = await test.relay(relaySession);
    const payload = structuredClone(canonical.sessionInfo.payload) as {
      track: { configName: string };
      player: { carClass?: string };
    };
    payload.track.configName = "";
    payload.player.carClass = "";
    relay.send("session.info", payload);
    relay.frame(2, 1, 5);
    relay.frame(2, 1, 6);
    await waitFor(async () => {
      const laps = await test.api("GET", `/api/sessions/${relaySession}`);
      return laps.json().hasRecording ? true : null;
    });
    relay.socket.close();
    await relay.closed;
    await test.app.close();
    const chunks = [...test.store.objects.keys()].filter((key) =>
      key.includes(`${relaySession}/chunks/`),
    );
    expect(chunks).toHaveLength(1);
  });

  it("lets the web app send deletes and revokes from a browser", async () => {
    const test = await rig();
    for (const method of ["DELETE", "PATCH", "POST"]) {
      const preflight = await test.app.inject({
        method: "OPTIONS",
        url: "/api/share-links/00000000-0000-4000-8000-000000000000",
        headers: {
          origin: APP_ORIGIN,
          "access-control-request-method": method,
          "access-control-request-headers": "authorization",
        },
      });
      expect(preflight.headers["access-control-allow-methods"]).toContain(
        method,
      );
    }
  });
});
