import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import type { ApiRateLimit } from "./api.js";
import { buildServer } from "./app.js";
import { type AuthVerifier, InvalidTokenError } from "./auth.js";
import { loadConfig } from "./config.js";
import type { AppDatabase } from "./db/client.js";
import { createSession, createShareLink, createUser } from "./db/records.js";
import { sessions } from "./db/schema.js";
import { startTestDatabase } from "./db/test-database.js";
import {
  LIVE_CLOSE,
  LiveHub,
  type LiveMessage,
  LiveTicketStore,
} from "./live.js";
import { SHARE_LIMITS } from "./share.js";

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

interface CreatedLink {
  id: string;
  sessionId: string;
  code: string;
  expiresAt: string;
  maxViewers: number;
  createdAt: string;
  revokedAt: string | null;
}

describe("share links", () => {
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

  async function createApp(shareJoinRateLimit?: ApiRateLimit) {
    const hub = new LiveHub();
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
        liveHub: hub,
        liveTickets: new LiveTicketStore(),
        ...(shareJoinRateLimit === undefined ? {} : { shareJoinRateLimit }),
      },
    );
    apps.push(app);
    await app.ready();
    return { app, hub };
  }

  let subjects = 0;

  async function ownerWithSession() {
    subjects += 1;
    const user = await createUser(database, `user_share_${subjects}`);
    const session = await createSession(database, {
      ownerUserId: user.id,
      relayDeviceId: null,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date(),
      recordingObjectKey: null,
    });
    return {
      userId: user.id,
      userToken: `user.${user.clerkSubject}`,
      sessionId: session.id,
    };
  }

  function createLink(
    app: FastifyInstance,
    owner: { userToken: string; sessionId: string },
    body?: Record<string, unknown>,
  ) {
    return app.inject({
      method: "POST",
      url: `/api/sessions/${owner.sessionId}/share-links`,
      headers: bearer(owner.userToken),
      ...(body === undefined ? {} : { payload: body }),
    });
  }

  async function shareCode(
    app: FastifyInstance,
    owner: { userToken: string; sessionId: string },
  ) {
    const response = await createLink(app, owner);
    expect(response.statusCode).toBe(201);
    return response.json<CreatedLink>();
  }

  function join(app: FastifyInstance, code: string) {
    return app.inject({
      method: "POST",
      url: "/share/live-ticket",
      payload: { code },
    });
  }

  async function watch(app: FastifyInstance, ticket: string) {
    const socket = await app.injectWS(
      `/live?ticket=${ticket}`,
      upgrade({ origin: APP_ORIGIN }),
    );
    sockets.push(socket);
    return socket;
  }

  async function spectate(app: FastifyInstance, code: string) {
    const response = await join(app, code);
    expect(response.statusCode).toBe(201);
    return watch(app, response.json<{ ticket: string }>().ticket);
  }

  async function watchAsOwner(
    app: FastifyInstance,
    owner: { userToken: string; sessionId: string },
  ) {
    const response = await app.inject({
      method: "POST",
      url: `/api/sessions/${owner.sessionId}/live-ticket`,
      headers: bearer(owner.userToken),
    });
    return watch(app, response.json<{ ticket: string }>().ticket);
  }

  async function endSession(sessionId: string) {
    await database
      .update(sessions)
      .set({ endedAt: new Date() })
      .where(eq(sessions.id, sessionId));
  }

  describe("POST /api/sessions/:id/share-links", () => {
    it("creates a link with a 6-character code shown once", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();

      const response = await createLink(app, owner);

      expect(response.statusCode).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      const link = response.json<CreatedLink>();
      expect(link.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
      expect(link).toMatchObject({
        sessionId: owner.sessionId,
        maxViewers: SHARE_LIMITS.defaultMaxViewers,
        revokedAt: null,
      });
      const lifetime = Date.parse(link.expiresAt) - Date.now();
      expect(lifetime).toBeGreaterThan(239 * 60_000);
      expect(lifetime).toBeLessThanOrEqual(240 * 60_000);
    });

    it("takes a viewer cap and lifetime within the limits", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();

      const custom = await createLink(app, owner, {
        expiresInMinutes: 30,
        maxViewers: 3,
      });
      expect(custom.statusCode).toBe(201);
      expect(custom.json<CreatedLink>().maxViewers).toBe(3);

      for (const body of [
        { maxViewers: 0 },
        { maxViewers: 26 },
        { expiresInMinutes: 4 },
        { expiresInMinutes: 1441 },
        { maxViewers: 2, extra: true },
      ]) {
        expect((await createLink(app, owner, body)).statusCode).toBe(400);
      }
    });

    it("answers 404 for someone else's session", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const stranger = await ownerWithSession();

      const response = await createLink(app, {
        userToken: stranger.userToken,
        sessionId: owner.sessionId,
      });

      expect(response.statusCode).toBe(404);
    });

    it("refuses a session that has ended, and an owner with too many links", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const ended = await ownerWithSession();
      await endSession(ended.sessionId);

      expect((await createLink(app, ended)).statusCode).toBe(409);

      for (
        let index = 0;
        index < SHARE_LIMITS.maxActiveLinksPerOwner;
        index++
      ) {
        expect((await createLink(app, owner)).statusCode).toBe(201);
      }
      expect((await createLink(app, owner)).statusCode).toBe(409);

      const { id } = (
        await app.inject({
          method: "GET",
          url: `/api/sessions/${owner.sessionId}/share-links`,
          headers: bearer(owner.userToken),
        })
      ).json<{ links: Array<{ id: string }> }>().links[0] ?? { id: "" };
      await app.inject({
        method: "DELETE",
        url: `/api/share-links/${id}`,
        headers: bearer(owner.userToken),
      });
      expect((await createLink(app, owner)).statusCode).toBe(201);
    });

    it("requires a signed-in user", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const response = await app.inject({
        method: "POST",
        url: `/api/sessions/${owner.sessionId}/share-links`,
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe("joining with a code", () => {
    it("lets a spectator watch the session and tells the owner", async () => {
      const { app, hub } = await createApp();
      const owner = await ownerWithSession();
      const ownerTab = await watchAsOwner(app, owner);
      const link = await shareCode(app, owner);

      const counted = nextMessage(ownerTab);
      const response = await join(app, ` ${link.code.toLowerCase()} `);
      expect(response.statusCode).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      const joined = response.json<{
        ticket: string;
        expiresAt: string;
        shareExpiresAt: string;
      }>();
      expect(joined.shareExpiresAt).toBe(link.expiresAt);
      const spectator = await watch(app, joined.ticket);

      expect(await counted).toMatchObject({
        type: "session.viewers",
        sessionId: owner.sessionId,
        payload: {
          spectators: 1,
          links: [{ shareLinkId: link.id, viewers: 1 }],
        },
      });

      const received = nextMessage(spectator);
      hub.publish({
        ...canonical.pitEvent,
        streamId: "engine",
        sessionId: owner.sessionId,
        seq: 0,
      } as LiveMessage);
      expect(await received).toMatchObject({
        type: "event.pit",
        sessionId: owner.sessionId,
      });

      const listed = await app.inject({
        method: "GET",
        url: `/api/sessions/${owner.sessionId}/share-links`,
        headers: bearer(owner.userToken),
      });
      expect(listed.statusCode).toBe(200);
      const { links } = listed.json<{
        links: Array<Record<string, unknown>>;
      }>();
      expect(links).toEqual([
        {
          id: link.id,
          sessionId: owner.sessionId,
          expiresAt: link.expiresAt,
          maxViewers: link.maxViewers,
          createdAt: link.createdAt,
          revokedAt: null,
          viewers: 1,
        },
      ]);
      expect(JSON.stringify(links)).not.toContain(link.code);
    });

    it("answers the same 404 for unknown, mistyped, expired and ended links", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const expired = await createShareLink(database, {
        ownerUserId: owner.userId,
        sessionId: owner.sessionId,
        expiresAt: new Date(Date.now() - 1000),
        maxViewers: 10,
      });
      const ended = await ownerWithSession();
      const endedLink = await shareCode(app, ended);
      await endSession(ended.sessionId);

      for (const code of ["ZZZZZZ", "0OIl1!", expired.code, endedLink.code]) {
        expect((await join(app, code)).statusCode).toBe(404);
      }
    });

    it("refuses a spectator whose link was revoked after joining", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const link = await shareCode(app, owner);
      const { ticket } = (await join(app, link.code)).json<{
        ticket: string;
      }>();

      await app.inject({
        method: "DELETE",
        url: `/api/share-links/${link.id}`,
        headers: bearer(owner.userToken),
      });

      await expect(watch(app, ticket)).rejects.toThrow(/404/);
    });

    it("limits how fast one client can try codes", async () => {
      const { app } = await createApp({ max: 2, timeWindow: 60_000 });
      expect((await join(app, "ZZZZZZ")).statusCode).toBe(404);
      expect((await join(app, "ZZZZZY")).statusCode).toBe(404);
      expect((await join(app, "ZZZZZX")).statusCode).toBe(429);
    });
  });

  describe("DELETE /api/share-links/:id", () => {
    it("closes the link's spectators and stops the code working", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const link = await shareCode(app, owner);
      const spectator = await spectate(app, link.code);
      const ended = closed(spectator);

      const response = await app.inject({
        method: "DELETE",
        url: `/api/share-links/${link.id}`,
        headers: bearer(owner.userToken),
      });

      expect(response.statusCode).toBe(204);
      expect(await ended).toEqual({
        code: LIVE_CLOSE.shareRevoked,
        reason: "share_revoked",
      });
      expect((await join(app, link.code)).statusCode).toBe(404);

      const again = await app.inject({
        method: "DELETE",
        url: `/api/share-links/${link.id}`,
        headers: bearer(owner.userToken),
      });
      expect(again.statusCode).toBe(204);
    });

    it("answers 404 for someone else's link", async () => {
      const { app } = await createApp();
      const owner = await ownerWithSession();
      const stranger = await ownerWithSession();
      const link = await shareCode(app, owner);

      const response = await app.inject({
        method: "DELETE",
        url: `/api/share-links/${link.id}`,
        headers: bearer(stranger.userToken),
      });

      expect(response.statusCode).toBe(404);
      expect((await join(app, link.code)).statusCode).toBe(201);
    });
  });

  it("closes spectators with the owner when the session is deleted", async () => {
    const { app } = await createApp();
    const owner = await ownerWithSession();
    const link = await shareCode(app, owner);
    const spectator = await spectate(app, link.code);
    const ended = closed(spectator);

    await app.inject({
      method: "DELETE",
      url: `/api/sessions/${owner.sessionId}`,
      headers: bearer(owner.userToken),
    });

    expect((await ended).code).toBe(LIVE_CLOSE.sessionEnded);
  });
});
