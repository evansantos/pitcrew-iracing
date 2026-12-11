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
import {
  LIVE_CLOSE,
  LIVE_STREAM_ID,
  LiveHub,
  type LiveMessage,
  LiveTicketStore,
} from "./live.js";

const APP_ORIGIN = "https://app.pitcrew.test";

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

/** injectWS has no socket address, which the rate limiter keys on. */
function upgrade(headers: Record<string, string> = {}) {
  return { headers, socket: { remoteAddress: "127.0.0.1" } } as never;
}

const canonical = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/protocol/fixtures/canonical.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Record<string, LiveMessage>;

function sessionInfo(sessionId: string, seq: number) {
  return {
    ...canonical.sessionInfo,
    streamId: "relay-stream",
    sessionId,
    seq,
    sentAt: new Date().toISOString(),
  };
}

function snapshot(sessionId: string, seq: number): LiveMessage {
  return {
    ...canonical.domainSnapshot,
    streamId: "engine",
    sessionId,
    seq,
  } as LiveMessage;
}

function nextMessage(socket: WebSocket) {
  return new Promise<LiveMessage>((resolve) => {
    socket.once("message", (data) => {
      resolve(JSON.parse(String(data)));
    });
  });
}

function closed(socket: WebSocket) {
  return new Promise<{ code: number; reason: string }>((resolve) => {
    socket.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString() });
    });
  });
}

describe("live session socket", () => {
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

  async function createApp() {
    const hub = new LiveHub();
    const tickets = new LiveTicketStore();
    const app = await buildServer(
      loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
        CORS_ORIGINS: APP_ORIGIN,
      }),
      { database, verifier: testVerifier, liveHub: hub, liveTickets: tickets },
    );
    apps.push(app);
    // injectWS, unlike inject, does not wait for the app to be ready.
    await app.ready();
    return { app, hub, tickets };
  }

  let subjects = 0;

  async function ownerWithSession() {
    subjects += 1;
    const user = await createUser(database, `user_live_${subjects}`);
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
      relayToken: paired.token,
      sessionId: session.id,
    };
  }

  async function ticketFor(
    app: FastifyInstance,
    userToken: string,
    sessionId: string,
  ) {
    const response = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/live-ticket`,
      headers: bearer(userToken),
    });
    return response;
  }

  async function watch(
    app: FastifyInstance,
    ticket: string,
    headers: Record<string, string> = { origin: APP_ORIGIN },
  ) {
    const socket = await app.injectWS(
      `/live?ticket=${ticket}`,
      upgrade(headers),
    );
    sockets.push(socket);
    return socket;
  }

  async function watchAs(
    app: FastifyInstance,
    owner: { userToken: string; sessionId: string },
  ) {
    const response = await ticketFor(app, owner.userToken, owner.sessionId);
    expect(response.statusCode).toBe(201);
    return watch(app, response.json<{ ticket: string }>().ticket);
  }

  describe("POST /api/sessions/:id/live-ticket", () => {
    it("issues a short-lived ticket to the session's owner", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();

      const response = await ticketFor(app, owner.userToken, owner.sessionId);

      expect(response.statusCode).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = response.json<{ ticket: string; expiresAt: string }>();
      expect(body.ticket).toMatch(/^plt_/);
      const lifetime = Date.parse(body.expiresAt) - Date.now();
      expect(lifetime).toBeGreaterThan(0);
      expect(lifetime).toBeLessThanOrEqual(30_000);
    });

    it("answers 404 for someone else's session", async () => {
      const { app, tickets } = await createApp();
      const owner = await ownerWithSession();
      const stranger = await ownerWithSession();

      const response = await ticketFor(
        app,
        stranger.userToken,
        owner.sessionId,
      );

      expect(response.statusCode).toBe(404);
      expect(tickets.size).toBe(0);
    });

    it("requires a signed-in user", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const response = await app.inject({
        method: "POST",
        url: `/api/sessions/${owner.sessionId}/live-ticket`,
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe("GET /live", () => {
    it("streams the relay's session info to the owner, tagged with the session", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const viewer = await watchAs(app, owner);
      const relay = await app.injectWS(
        `/relay/ingest?sessionId=${owner.sessionId}`,
        upgrade(bearer(owner.relayToken)),
      );
      sockets.push(relay);

      const received = nextMessage(viewer);
      relay.send(JSON.stringify(sessionInfo(owner.sessionId, 0)));

      expect(await received).toMatchObject({
        type: "session.info",
        sessionId: owner.sessionId,
        streamId: LIVE_STREAM_ID,
        seq: 0,
        payload: canonical.sessionInfo?.payload,
      });
    });

    it("gives a reconnecting viewer the latest snapshot first", async () => {
      const { app, hub } = await createApp();
      const owner = await ownerWithSession();
      hub.publish(snapshot(owner.sessionId, 0));

      const first = await watchAs(app, owner);
      first.terminate();

      const response = await ticketFor(app, owner.userToken, owner.sessionId);
      const { ticket } = response.json<{ ticket: string }>();
      const replayed: LiveMessage[] = [];
      let sawPit: () => void = () => {};
      const pit = new Promise<void>((resolve) => {
        sawPit = resolve;
      });
      // The replay is sent as soon as the socket opens, so listen from the start.
      const again = await app.injectWS(
        `/live?ticket=${ticket}`,
        upgrade({ origin: APP_ORIGIN }),
        {
          onInit(socket) {
            socket.on("message", (data) => {
              const received = JSON.parse(String(data)) as LiveMessage;
              replayed.push(received);
              if (received.type === "event.pit") {
                sawPit();
              }
            });
          },
        },
      );
      sockets.push(again);
      hub.publish({
        ...canonical.pitEvent,
        streamId: "engine",
        sessionId: owner.sessionId,
        seq: 1,
      } as LiveMessage);
      await pit;

      expect(replayed.map((m) => m.type)).toEqual([
        "domain.snapshot",
        "event.pit",
      ]);
      expect(replayed.every((m) => m.sessionId === owner.sessionId)).toBe(true);
    });

    it("sends a viewer nothing from another session", async () => {
      const { app, hub } = await createApp();
      const owner = await ownerWithSession();
      const other = await ownerWithSession();
      const viewer = await watchAs(app, owner);
      const seen: LiveMessage[] = [];
      viewer.on("message", (data) => {
        seen.push(JSON.parse(String(data)));
      });

      hub.publish(snapshot(other.sessionId, 0));
      const mine = nextMessage(viewer);
      hub.publish(snapshot(owner.sessionId, 0));
      await mine;

      expect(seen.map((m) => m.sessionId)).toEqual([owner.sessionId]);
    });

    it("refuses a missing, malformed, unknown or reused ticket", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();

      await expect(
        app.injectWS("/live", upgrade({ origin: APP_ORIGIN })),
      ).rejects.toThrow(/400/);
      await expect(watch(app, "not-a-ticket")).rejects.toThrow(/400/);
      await expect(watch(app, `plt_${"A".repeat(43)}`)).rejects.toThrow(/401/);

      const response = await ticketFor(app, owner.userToken, owner.sessionId);
      const { ticket } = response.json<{ ticket: string }>();
      await watch(app, ticket);
      await expect(watch(app, ticket)).rejects.toThrow(/401/);
    });

    it("refuses a page on another origin", async () => {
      const { app, tickets } = await createApp();
      const owner = await ownerWithSession();
      const response = await ticketFor(app, owner.userToken, owner.sessionId);
      const { ticket } = response.json<{ ticket: string }>();

      await expect(
        watch(app, ticket, { origin: "https://evil.example" }),
      ).rejects.toThrow(/403/);
      // The ticket was not spent on the refused attempt.
      expect(tickets.size).toBe(1);
    });

    it("refuses a ticket whose session was deleted before connecting", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const response = await ticketFor(app, owner.userToken, owner.sessionId);
      const { ticket } = response.json<{ ticket: string }>();

      const deleted = await app.inject({
        method: "DELETE",
        url: `/api/sessions/${owner.sessionId}`,
        headers: bearer(owner.userToken),
      });
      expect(deleted.statusCode).toBe(204);

      await expect(watch(app, ticket)).rejects.toThrow(/404/);
    });

    it("closes viewers when the owner deletes the session", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const viewer = await watchAs(app, owner);
      const ended = closed(viewer);

      await app.inject({
        method: "DELETE",
        url: `/api/sessions/${owner.sessionId}`,
        headers: bearer(owner.userToken),
      });

      expect(await ended).toEqual({
        code: LIVE_CLOSE.sessionEnded,
        reason: "session_ended",
      });
    });

    it("closes viewers on shutdown", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const viewer = await watchAs(app, owner);
      const ended = closed(viewer);

      await app.close();
      apps.splice(apps.indexOf(app), 1);

      expect((await ended).code).toBe(LIVE_CLOSE.goingAway);
    });
  });
});
