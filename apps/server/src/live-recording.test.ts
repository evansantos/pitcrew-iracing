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
import { shareLinks } from "./db/schema.js";
import { startTestDatabase } from "./db/test-database.js";
import { INGEST_CLOSE, IngestGateway } from "./ingest.js";
import { LIVE_CLOSE } from "./live.js";
import { MemoryObjectStore } from "./object-store.js";
import { readRecordingLines } from "./recording.js";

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
  payload: {
    session?: { type?: string };
    sessionTimeSeconds?: number;
    points?: unknown;
  };
}

/** injectWS has no socket address, which the rate limiter keys on. */
function upgrade(headers: Record<string, string> = {}) {
  return { headers, socket: { remoteAddress: "127.0.0.1" } } as never;
}

/** The app with real relay and viewer sockets, from practice into the race. */
/** A database whose new and changed rows, or those of one table, wait while it is held. */
function holdWrites(db: AppDatabase) {
  let closed: Promise<void> | null = null;
  let only: unknown = null;
  let open = () => {};
  let waiting = 0;
  const later = (query: () => PromiseLike<unknown>, gate: Promise<void>) => {
    waiting += 1;
    return gate.then(query);
  };
  /** Keeps the builder's chain and delays only the moment it is awaited. */
  const delayed = (builder: object): object =>
    new Proxy(builder, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") {
          return value;
        }
        if (property === "then") {
          return (...args: Parameters<PromiseLike<unknown>["then"]>) => {
            const query = target as PromiseLike<unknown>;
            const gate = closed;
            return (
              gate === null ? query : later(async () => query, gate)
            ).then(...args);
          };
        }
        return (...args: unknown[]) => {
          const next: unknown = value.apply(target, args);
          return typeof next === "object" && next !== null
            ? delayed(next)
            : next;
        };
      },
    });
  const proxy = new Proxy(db, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property);
      if (typeof value !== "function") {
        return value;
      }
      const method = value.bind(target) as (...args: unknown[]) => object;
      return property === "insert" || property === "update"
        ? (...args: unknown[]) =>
            only === null || only === args[0]
              ? delayed(method(...args))
              : method(...args)
        : method;
    },
  });
  return {
    db: proxy as AppDatabase,
    waiting: () => waiting,
    hold(table: unknown = null) {
      only = table;
      closed = new Promise((resolve) => {
        open = resolve;
      });
    },
    release() {
      closed = null;
      open();
    },
  };
}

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

  async function rig(
    store = new MemoryObjectStore(),
    db = database,
    ingestGateway = new IngestGateway(),
  ) {
    subjects += 1;
    const subject = `user_follow_${subjects}`;
    const user = await createUser(database, subject);
    const { code } = await createPairingCode(database, user.id);
    const paired = await redeemPairingCode(database, { code, label: "Rig" });
    if (paired === null) {
      throw new Error("pairing failed");
    }
    const app = await buildServer(
      loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
        CORS_ORIGINS: APP_ORIGIN,
      }),
      {
        database: db,
        ingestGateway,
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

    /** Another sim PC of the same owner. */
    async function pairAnother(): Promise<string> {
      const next = await createPairingCode(database, user.id);
      const other = await redeemPairingCode(database, {
        code: next.code,
        label: "Second rig",
      });
      return other?.token ?? "";
    }

    async function relay(sessionId: string, token = paired?.token) {
      const socket = await app.injectWS(
        `/relay/ingest?sessionId=${sessionId}`,
        upgrade({ authorization: `Bearer ${token}` }),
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
        return {
          status: ticket.statusCode,
          received: [] as Received[],
          closed: [] as number[],
        };
      }
      const received: Received[] = [];
      const closed: number[] = [];
      const socket = await app.injectWS(
        `/live?ticket=${ticket.json().ticket}`,
        upgrade(),
        {
          onInit(ws) {
            ws.on("message", (data) => {
              received.push(JSON.parse(String(data)));
            });
            ws.on("close", (code) => {
              closed.push(code);
            });
          },
        },
      );
      sockets.push(socket);
      return { status: 201, received, closed };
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

    return {
      app,
      ownerId: user.id,
      api,
      store,
      relaySession,
      relay,
      pairAnother,
      watch,
      openSession,
    };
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

  async function framesIn(
    store: MemoryObjectStore,
    sessionId: string,
  ): Promise<number> {
    const lines = await readRecordingLines(
      store,
      `${[...store.objects.keys()].find((key) => key.includes(sessionId))?.split(sessionId)[0]}${sessionId}/`,
    );
    return lines.filter((line) => line.includes('"relay.raw_frame"')).length;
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

  it("sends the track's outline to a viewer, and to one who joins later", async () => {
    const test = await rig();
    const relaySession = await test.relaySession();
    const relay = await test.relay(relaySession);
    const outlines = (received: Received[]) =>
      received.filter(
        (message) =>
          message.type === "track.outline" && message.payload.points !== null,
      );
    const viewer = await test.watch(
      `/api/sessions/${relaySession}/live-ticket`,
    );
    relay.send("session.info", {
      ...canonical.sessionInfo.payload,
      track: { name: "Ring", configName: "", id: 5, lengthMeters: 400 },
    });
    // A 400 m circle at 50 m/s, 25 frames a second.
    for (let i = 0; i <= 230; i += 1) {
      const progress = 0.9 + i / 200;
      relay.send("relay.raw_frame", {
        ...canonical.relayRawFrame.payload,
        SessionTime: 10 + i / 25,
        SessionTick: i,
        LapDistPct: progress % 1,
        YawNorth: 2 * Math.PI * progress,
        VelocityX: 50,
        VelocityY: 0,
      });
      if (i % 5 === 0) {
        // The gateway takes 40 frames a second and a small burst.
        await new Promise((resolve) => setTimeout(resolve, 130));
      }
    }
    await waitFor(async () =>
      outlines(viewer.received).length > 0 ? true : null,
    );
    const later = await test.watch(`/api/sessions/${relaySession}/live-ticket`);
    await waitFor(async () =>
      outlines(later.received).length > 0 ? true : null,
    );
    expect(outlines(later.received)[0]?.payload).toEqual(
      outlines(viewer.received)[0]?.payload,
    );
    expect(outlines(viewer.received)).toHaveLength(1);
  }, 20_000);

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

  it("keeps an open spectator with the race when another relay takes it over", async () => {
    const test = await rig();
    const practice = await test.relaySession();
    const first = await test.relay(practice);
    first.info(0, "practice");
    first.frame(0, 1, 10);
    await test.openSession("practice");
    const link = (
      await test.api("POST", `/api/sessions/${practice}/share-links`)
    ).json();
    const spectator = await test.watch("/share/live-ticket", {
      code: link.code,
    });
    const owner = await test.watch(`/api/sessions/${practice}/live-ticket`);

    first.info(2, "race");
    first.frame(2, 1, 5);
    const race = await test.openSession("race");
    await waitFor(async () => {
      const listed = await test.api("GET", `/api/sessions/${race}/share-links`);
      return listed.json().links.length === 1 ? true : null;
    });
    first.socket.close();
    await first.closed;

    // The relay restarts and asks for a session of its own.
    const second = await test.relay(await test.relaySession("race"));
    second.info(2, "race");
    for (let index = 0; index < 5; index += 1) {
      second.frame(2, 1, 40 + index);
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    const last = (received: Received[]) =>
      received.findLast((message) => message.type === "domain.snapshot")
        ?.payload.sessionTimeSeconds;
    for (const viewer of [spectator, owner]) {
      await waitFor(async () => (last(viewer.received) === 44 ? true : null));
      // The web client drops any id but the one this connection began with.
      expect(
        new Set(viewer.received.map((message) => message.sessionId)).size,
      ).toBe(1);
    }

    // The finished practice can go now. The owner's page was opened on it and
    // ends. The spectator watches through a link that is valid for the race.
    const deleted = await test.api("DELETE", `/api/sessions/${practice}`);
    expect(deleted.statusCode).toBe(204);
    await waitFor(async () => owner.closed[0] ?? null);
    expect(owner.closed).toEqual([4004]);
    second.frame(2, 1, 45);
    await waitFor(async () => (last(spectator.received) === 45 ? true : null));
    expect(spectator.closed).toEqual([]);

    // It is still that link's spectator: counted, and closed on revoke.
    const listed = await test.api("GET", `/api/sessions/${race}/share-links`);
    expect(listed.json().links).toMatchObject([{ id: link.id, viewers: 1 }]);
    await test.api("DELETE", `/api/share-links/${link.id}`);
    await waitFor(async () =>
      spectator.closed.length > 0 ? spectator.closed[0] : null,
    );
    expect(spectator.closed).toEqual([4005]);
  });

  it("moves a code to the last event when the events change quickly", async () => {
    const test = await rig();
    // The first event records into an older open row, not the relay's own.
    const older = await test.relaySession();
    const before = await test.relay(older);
    before.info(0, "practice");
    before.frame(0, 1, 10);
    await test.openSession("practice");
    before.socket.close();
    await before.closed;
    const { code } = (
      await test.api("POST", `/api/sessions/${older}/share-links`)
    ).json();
    const relay = await test.relay(await test.relaySession());
    relay.info(0, "practice");
    relay.frame(0, 1, 20);
    relay.info(1, "qualify");
    relay.info(2, "race");
    relay.frame(2, 1, 5);
    const race = await waitFor(async () => {
      const list = (await test.api("GET", "/api/sessions")).json().sessions as {
        id: string;
        sessionType: string;
      }[];
      return list.find((session) => session.sessionType === "race")?.id ?? null;
    });
    const links = await waitFor(async () => {
      const listed = await test.api("GET", `/api/sessions/${race}/share-links`);
      return listed.json().links.length > 0 ? listed.json().links : null;
    });
    expect(links).toHaveLength(1);

    const spectator = await waitFor(async () => {
      const joined = await test.watch("/share/live-ticket", { code });
      return joined.status === 201 ? joined : null;
    });
    await waitFor(async () => (spectator.received.length > 0 ? true : null));
    expect(spectator.received[0]?.payload.session?.type).toBe("race");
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

  it("keeps the race when the finished practice is deleted under it", async () => {
    const test = await rig();
    const practice = await test.relaySession();
    const relay = await test.relay(practice);
    relay.info(0, "practice");
    relay.frame(0, 1, 10);
    await test.openSession("practice");
    relay.info(2, "race");
    const race = await test.openSession("race");

    // The relay still streams under this id and needs the row to reconnect.
    expect(
      (await test.api("DELETE", `/api/sessions/${practice}`)).statusCode,
    ).toBe(409);
    const viewer = await test.watch(`/api/sessions/${race}/live-ticket`);
    for (let index = 0; index < 10; index += 1) {
      relay.frame(2, 1, 5 + index / 20);
    }
    await waitFor(async () =>
      plans(viewer.received).length > 0 ? true : null,
    );
    relay.socket.close();
    await relay.closed;
    const deleted = await waitFor(async () => {
      const answer = await test.api("DELETE", `/api/sessions/${practice}`);
      return answer.statusCode === 204 ? answer : null;
    });
    expect(deleted.statusCode).toBe(204);
    await test.app.close();
    expect(await framesIn(test.store, race)).toBe(10);
  });

  it("gives viewers back to the first relay when a second one leaves", async () => {
    const test = await rig();
    const first = await test.relaySession("race");
    const one = await test.relay(first);
    one.info(2, "race");
    one.frame(2, 1, 5);
    await test.openSession("race");
    const early = await test.watch(`/api/sessions/${first}/live-ticket`);

    // A second sim PC in the same race records into the same row.
    const two = await test.relay(
      await test.relaySession("practice"),
      await test.pairAnother(),
    );
    two.info(2, "race");
    two.frame(2, 1, 6);
    await test.openSession("race");
    two.socket.close();
    await two.closed;

    const late = await test.watch(`/api/sessions/${first}/live-ticket`);
    const seen = [early, late].map((viewer) => plans(viewer.received).length);
    for (let index = 0; index < 5; index += 1) {
      one.frame(2, 1, 7 + index);
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    expect(plans(early.received).length).toBeGreaterThan(seen[0] ?? 0);
    expect(plans(late.received).length).toBeGreaterThan(seen[1] ?? 0);
  });

  it("returns to a relay's own session after a restarted one used its recording", async () => {
    const test = await rig();
    const first = await test.relaySession("race");
    const before = await test.relay(first);
    before.info(2, "race");
    before.frame(2, 5, 500);
    await test.openSession("race");
    before.socket.close();
    await before.closed;
    const between = await test.relay(await test.relaySession("practice"));
    between.info(2, "race");
    between.frame(2, 5, 510);
    await test.openSession("race");
    between.socket.close();
    await between.closed;

    const after = await test.relay(first);
    after.info(2, "race");
    const viewer = await test.watch(`/api/sessions/${first}/live-ticket`);
    const seen = plans(viewer.received).length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    after.frame(2, 5, 520);
    after.frame(2, 5, 521);
    await waitFor(async () =>
      plans(viewer.received).length > seen + 1 ? true : null,
    );
  });

  it("leaves a code with the race when another relay moves on", async () => {
    const test = await rig();
    const first = await test.relaySession("race");
    const racing = await test.relay(first);
    racing.info(2, "race");
    racing.frame(2, 1, 5);
    await test.openSession("race");
    const { code } = (
      await test.api("POST", `/api/sessions/${first}/share-links`)
    ).json();
    const other = await test.relay(
      await test.relaySession("practice"),
      await test.pairAnother(),
    );
    other.info(2, "race");
    other.frame(2, 1, 6);
    await test.openSession("race");
    other.info(3, "practice");
    other.frame(3, 1, 7);
    await waitFor(async () => {
      const list = (await test.api("GET", "/api/sessions")).json().sessions as {
        endedAt: string | null;
      }[];
      return list.filter((session) => session.endedAt === null).length === 2
        ? true
        : null;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const spectator = await test.watch("/share/live-ticket", { code });
    racing.frame(2, 1, 8);
    await waitFor(async () =>
      plans(spectator.received).length > 0 ? true : null,
    );
    expect(spectator.received[0]?.payload.session?.type).toBe("race");
  });

  it("ends a spectator's view, and their code, when their event starts over", async () => {
    const test = await rig();
    const session = await test.relaySession("race");
    const relay = await test.relay(session);
    relay.info(2, "race");
    for (const lap of [1, 5, 9]) {
      relay.frame(2, lap, lap * 90);
    }
    await test.openSession("race");
    const { code } = (
      await test.api("POST", `/api/sessions/${session}/share-links`)
    ).json();
    const spectator = await test.watch("/share/live-ticket", { code });
    const owner = await test.watch(`/api/sessions/${session}/live-ticket`);
    await waitFor(async () =>
      plans(spectator.received).length > 0 ? true : null,
    );

    // The same relay, still under the id of the recording that just ended.
    relay.frame(2, 1, 5);
    const again = await waitFor(async () => {
      const list = (await test.api("GET", "/api/sessions")).json().sessions as {
        id: string;
        endedAt: string | null;
      }[];
      return (
        list.find((row) => row.endedAt === null && row.id !== session)?.id ??
        null
      );
    });
    await waitFor(async () => (spectator.closed.length > 0 ? true : null));
    expect(spectator.closed).toEqual([LIVE_CLOSE.sessionEnded]);
    const seen = spectator.received.length;
    const shown = owner.received.length;
    for (let i = 0; i < 5; i += 1) {
      relay.frame(2, 1, 6 + i);
    }
    // The owner's page goes on with their relay.
    await waitFor(async () => (owner.received.length > shown ? true : null));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spectator.received).toHaveLength(seen);
    expect((await test.watch("/share/live-ticket", { code })).status).toBe(404);
    const links = await test.api("GET", `/api/sessions/${again}/share-links`);
    expect(links.json().links).toEqual([]);
  });

  it("shows a spectator nothing of a new event while its recording is not known", async () => {
    const gate = holdWrites(database);
    const test = await rig(new MemoryObjectStore(), gate.db);
    const session = await test.relaySession("race");
    const relay = await test.relay(session);
    relay.info(2, "race");
    for (const lap of [1, 5, 9]) {
      relay.frame(2, lap, lap * 90);
    }
    await test.openSession("race");
    const { code } = (
      await test.api("POST", `/api/sessions/${session}/share-links`)
    ).json();
    const spectator = await test.watch("/share/live-ticket", { code });
    const owner = await test.watch(`/api/sessions/${session}/live-ticket`);
    await waitFor(async () =>
      plans(spectator.received).length > 0 ? true : null,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const seen = spectator.received.length;
    const shown = owner.received.length;

    // The event starts over while the database takes its time.
    gate.hold();
    for (let i = 0; i < 10; i += 1) {
      relay.frame(2, 1, 5 + i);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await waitFor(async () => (owner.received.length > shown ? true : null));
    expect(gate.waiting()).toBeGreaterThan(0);
    // Not to those who watch, and not from the cache to one who comes now.
    const late = await test.watch("/share/live-ticket", { code });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(spectator.received).toHaveLength(seen);
    expect(late.received).toEqual([]);
    expect(spectator.closed).toEqual([]);

    gate.release();
    await waitFor(async () => (spectator.closed.length > 0 ? true : null));
    expect(spectator.closed).toEqual([LIVE_CLOSE.sessionEnded]);
    expect(spectator.received).toHaveLength(seen);
    expect(late.received).toEqual([]);
    expect((await test.watch("/share/live-ticket", { code })).status).toBe(404);

    // A code for the new event works.
    const next = (
      await test.api("POST", `/api/sessions/${session}/share-links`)
    ).json();
    const invited = await test.watch("/share/live-ticket", { code: next.code });
    relay.frame(2, 1, 30);
    await waitFor(async () =>
      plans(invited.received).length > 0 ? true : null,
    );
  });

  it.each(["with its first message", "after its session info"])(
    "holds spectators of a relay that comes back to a new event, %s",
    async (when) => {
      const gate = holdWrites(database);
      const gateway = new IngestGateway();
      const test = await rig(new MemoryObjectStore(), gate.db, gateway);
      const { ownerId } = test;
      const session = await test.relaySession("race");
      const before = await test.relay(session);
      before.info(2, "race");
      for (const lap of [1, 5, 9]) {
        before.frame(2, lap, lap * 90);
      }
      await test.openSession("race");
      const { code } = (
        await test.api("POST", `/api/sessions/${session}/share-links`)
      ).json();
      const spectator = await test.watch("/share/live-ticket", { code });
      await waitFor(async () =>
        plans(spectator.received).length > 0 ? true : null,
      );
      // The server's own view of it, so that it has let go of the recording.
      const gone = new Promise<void>((resolve) => {
        gateway.onClosed(() => resolve());
      });
      gateway.disconnectSession(ownerId, session);
      await gone;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const frames = () =>
        spectator.received.filter(({ type }) => type !== "session.info").length;
      const seen = frames();

      const relay = await test.relay(session);
      // The server confirms the relay first, and that writes to the database.
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (when === "with its first message") {
        gate.hold();
      }
      relay.info(2, "race");
      if (when !== "with its first message") {
        await new Promise((resolve) => setTimeout(resolve, 200));
        gate.hold();
      }
      for (let i = 0; i < 5; i += 1) {
        relay.frame(2, 1, 5 + i);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(gate.waiting()).toBeGreaterThan(0);
      expect(frames()).toBe(seen);
      gate.release();
      await waitFor(async () => (spectator.closed.length > 0 ? true : null));
      expect(frames()).toBe(seen);
    },
  );

  it("shows and records nothing of the next event under the last one, when its frames come first", async () => {
    const test = await rig();
    const session = await test.relaySession();
    const relay = await test.relay(session);
    relay.info(0, "practice");
    relay.frame(0, 1, 10);
    await test.openSession("practice");
    const { code } = (
      await test.api("POST", `/api/sessions/${session}/share-links`)
    ).json();
    const spectator = await test.watch("/share/live-ticket", { code });
    const owner = await test.watch(`/api/sessions/${session}/live-ticket`);
    await waitFor(async () =>
      plans(spectator.received).length > 0 ? true : null,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const seen = spectator.received.length;
    const shown = owner.received.length;

    // The race, on the same lap number, before its session info.
    for (let i = 0; i < 6; i += 1) {
      relay.frame(2, 1, 5 + i);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await waitFor(async () => (owner.received.length > shown ? true : null));
    const late = await test.watch("/share/live-ticket", { code });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(spectator.received).toHaveLength(seen);
    expect(late.received).toEqual([]);

    relay.info(2, "race");
    const race = await test.openSession("race");
    for (const viewer of [spectator, late]) {
      await waitFor(async () =>
        viewer.received.some(({ payload }) => payload.session?.type === "race")
          ? true
          : null,
      );
      expect(viewer.closed).toEqual([]);
    }
    relay.socket.close();
    await test.app.close();
    // All six frames are in the race's recording and none in the practice's.
    expect(await framesIn(test.store, session)).toBe(1);
    expect(await framesIn(test.store, race)).toBe(6);
  });

  it("sends a spectator no cached values that are not their event's", async () => {
    const test = await rig();
    const session = await test.relaySession();
    const relay = await test.relay(session);
    relay.info(0, "practice");
    relay.frame(0, 1, 10);
    await test.openSession("practice");
    const { code } = (
      await test.api("POST", `/api/sessions/${session}/share-links`)
    ).json();
    const spectator = await test.watch("/share/live-ticket", { code });
    await waitFor(async () =>
      plans(spectator.received).length > 0 ? true : null,
    );
    const pause = () => new Promise((resolve) => setTimeout(resolve, 200));
    await pause();
    /** Everything made from a frame: fuel, speed and positions. */
    const values = (viewer: { received: Received[] }) =>
      viewer.received.filter(
        ({ type }) => type !== "session.info" && type !== "track.outline",
      ).length;
    const infos = (viewer: { received: Received[] }, type: string) =>
      viewer.received.filter(({ payload }) => payload.session?.type === type)
        .length;
    const seen = values(spectator);

    // One frame of the race, and then the practice's own info once more. The
    // recorder drops the frame. What was made from it is still the latest.
    relay.frame(2, 1, 5);
    relay.info(0, "practice");
    await waitFor(async () => (infos(spectator, "practice") > 1 ? true : null));
    const late = await test.watch("/share/live-ticket", { code });
    await waitFor(async () => (infos(late, "practice") > 0 ? true : null));
    await pause();
    expect(values(spectator)).toBe(seen);
    // The last snapshot is still the practice's own. The fuel is not.
    expect(plans(late.received)).toEqual([]);
    const lateSeen = values(late);
    relay.frame(0, 1, 11);
    for (const viewer of [spectator, late]) {
      const before = viewer === late ? lateSeen : seen;
      await waitFor(async () => (values(viewer) > before ? true : null));
    }
    await pause();

    // The race's info, before its first frame: nothing of the practice under it.
    const practice = [values(spectator), values(late)];
    relay.info(2, "race");
    const race = await test.openSession("race");
    await waitFor(async () => (infos(spectator, "race") > 0 ? true : null));
    const owner = await test.api("POST", `/api/sessions/${race}/share-links`);
    const invited = await test.watch("/share/live-ticket", {
      code: owner.json().code,
    });
    await waitFor(async () => (infos(invited, "race") > 0 ? true : null));
    await pause();
    expect([values(spectator), values(late)]).toEqual(practice);
    expect(values(invited)).toBe(0);
    relay.frame(2, 1, 5);
    await waitFor(async () =>
      values(invited) > 0 &&
      values(spectator) > (practice[0] ?? 0) &&
      values(late) > (practice[1] ?? 0)
        ? true
        : null,
    );
  });

  it("moves a spectator only once the database has moved their link", async () => {
    const gate = holdWrites(database);
    const test = await rig(new MemoryObjectStore(), gate.db);
    const session = await test.relaySession();
    const relay = await test.relay(session);
    relay.info(0, "practice");
    relay.frame(0, 1, 10);
    await test.openSession("practice");
    const { code } = (
      await test.api("POST", `/api/sessions/${session}/share-links`)
    ).json();
    const spectator = await test.watch("/share/live-ticket", { code });
    await waitFor(async () =>
      plans(spectator.received).length > 0 ? true : null,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const seen = spectator.received.length;

    // Only the link waits. The race's recording opens as usual.
    gate.hold(shareLinks);
    relay.info(2, "race");
    await test.openSession("race");
    for (let i = 0; i < 6; i += 1) {
      relay.frame(2, 1, 5 + i);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(gate.waiting()).toBe(1);
    expect(spectator.received).toHaveLength(seen);
    gate.release();
    await waitFor(async () =>
      spectator.received.length > seen + 1 ? true : null,
    );
    expect(spectator.closed).toEqual([]);
  });

  it("holds a spectator between practice and race until their link is there", async () => {
    const gate = holdWrites(database);
    const test = await rig(new MemoryObjectStore(), gate.db);
    const session = await test.relaySession();
    const relay = await test.relay(session);
    relay.info(0, "practice");
    relay.frame(0, 1, 10);
    await test.openSession("practice");
    const { code } = (
      await test.api("POST", `/api/sessions/${session}/share-links`)
    ).json();
    const spectator = await test.watch("/share/live-ticket", { code });
    await waitFor(async () =>
      plans(spectator.received).length > 0 ? true : null,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const seen = spectator.received.length;

    gate.hold();
    relay.info(2, "race");
    relay.frame(2, 1, 5);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(spectator.received).toHaveLength(seen);
    gate.release();
    // Then they get what they missed, and go on.
    await waitFor(async () =>
      spectator.received.some(
        (message) => message.payload.session?.type === "race",
      )
        ? true
        : null,
    );
    expect(spectator.closed).toEqual([]);
  });

  it("does not open a later evening to an earlier evening's code", async () => {
    const test = await rig();
    const first = await test.relaySession("race");
    const evening = await test.relay(first);
    evening.info(2, "race");
    for (const lap of [1, 5, 9]) {
      evening.frame(2, lap, lap * 90);
    }
    await test.openSession("race");
    const { code } = (
      await test.api("POST", `/api/sessions/${first}/share-links`)
    ).json();
    evening.socket.close();
    await evening.closed;

    // The same kind of session next day reuses the open row until its laps
    // start over, and then gets a row of its own.
    const next = await test.relay(await test.relaySession("race"));
    next.info(2, "race");
    next.frame(2, 1, 5);
    await waitFor(async () => {
      const session = await test.api("GET", `/api/sessions/${first}`);
      return session.json().endedAt === null ? null : true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await test.watch("/share/live-ticket", { code })).status).toBe(404);
  });

  it("writes nothing to a session being deleted when its relay comes back", async () => {
    class SlowDeletes extends MemoryObjectStore {
      override async delete(key: string): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 800));
        await super.delete(key);
      }
    }
    const test = await rig(new SlowDeletes());
    const session = await test.relaySession("race");
    const relay = await test.relay(session);
    relay.info(2, "race");
    // Past one 64 KiB chunk, so there are objects to delete.
    for (let index = 0; index < 60; index += 1) {
      relay.frame(2, 1, 5 + index / 20);
      await new Promise((resolve) => setTimeout(resolve, 26));
    }
    const deleting = test.api("DELETE", `/api/sessions/${session}`);
    await relay.closed;
    const back = await test.relay(session);
    back.info(2, "race");
    for (let index = 0; index < 45; index += 1) {
      back.frame(2, 1, 9 + index / 20);
      await new Promise((resolve) => setTimeout(resolve, 26));
    }
    expect((await deleting).statusCode).toBe(204);
    const kept = await test.openSession("race");
    expect(kept).not.toBe(session);
    back.socket.close();
    await back.closed;
    await test.app.close();
    expect(
      [...test.store.objects.keys()].filter((key) => key.includes(session)),
    ).toEqual([]);
    expect(await framesIn(test.store, kept)).toBe(45);
  }, 20_000);

  it("keeps recording when a delete fails on storage", async () => {
    class DownForLists extends MemoryObjectStore {
      down = false;
      override async list(prefix: string): Promise<string[]> {
        if (this.down) {
          throw new Error("storage down");
        }
        return super.list(prefix);
      }
    }
    const store = new DownForLists();
    const test = await rig(store);
    const session = await test.relaySession("race");
    const relay = await test.relay(session);
    relay.info(2, "race");
    relay.frame(2, 1, 5);
    await waitFor(async () => {
      const row = await test.api("GET", `/api/sessions/${session}`);
      return row.json().hasRecording ? true : null;
    });
    store.down = true;
    expect(
      (await test.api("DELETE", `/api/sessions/${session}`)).statusCode,
    ).toBe(500);
    store.down = false;
    relay.frame(2, 1, 6);
    relay.socket.close();
    await relay.closed;
    await test.app.close();
    expect(await framesIn(store, session)).toBe(2);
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
