import { APP_LOCALES, UNIT_SYSTEMS } from "@pitcrew/core";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTVerifyGetKey,
  SignJWT,
} from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "./app.js";
import { type AuthVerifier, createJwtVerifier } from "./auth.js";
import { loadConfig } from "./config.js";
import type { AppDatabase } from "./db/client.js";
import { createLap, createSession, createUser } from "./db/records.js";
import { laps, USER_LOCALES, USER_UNIT_SYSTEMS, users } from "./db/schema.js";
import { startTestDatabase } from "./db/test-database.js";

const ISSUER = "https://clerk.pit.example";
const WEB_ORIGIN = "https://pit.example";

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

describe("signed-in API", () => {
  let database: AppDatabase;
  let closeDatabase: () => Promise<void> = async () => {};
  let signingKey: KeyPair;
  let otherKey: KeyPair;
  let keys: JWTVerifyGetKey;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    const test = await startTestDatabase();
    database = test.db;
    closeDatabase = test.close;
    signingKey = await generateKeyPair("RS256");
    otherKey = await generateKeyPair("RS256");
    const jwk = await exportJWK(signingKey.publicKey);
    keys = createLocalJWKSet({
      keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }],
    });
  }, 120_000);

  afterEach(async () => {
    await Promise.all(apps.splice(0).map(async (app) => app.close()));
  });

  afterAll(async () => {
    await closeDatabase();
  });

  function verifier(): AuthVerifier {
    return createJwtVerifier({
      issuer: ISSUER,
      authorizedParties: [WEB_ORIGIN],
      keys,
    });
  }

  async function createApp(
    options: {
      verifier?: AuthVerifier;
      rateLimit?: { max: number; timeWindow: number };
    } = {},
  ) {
    const app = await buildServer(
      loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
      }),
      {
        database,
        verifier: options.verifier ?? verifier(),
        ...(options.rateLimit === undefined
          ? {}
          : { apiRateLimit: options.rateLimit }),
      },
    );
    apps.push(app);
    return app;
  }

  async function token(
    subject: string,
    overrides: {
      issuer?: string;
      azp?: string | null;
      expiresIn?: string;
      key?: KeyPair;
    } = {},
  ): Promise<string> {
    const claims: Record<string, string> = {};
    const azp = overrides.azp === undefined ? WEB_ORIGIN : overrides.azp;
    if (azp !== null) {
      claims.azp = azp;
    }
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setSubject(subject)
      .setIssuer(overrides.issuer ?? ISSUER)
      .setIssuedAt()
      .setExpirationTime(overrides.expiresIn ?? "5m")
      .sign((overrides.key ?? signingKey).privateKey);
  }

  function bearer(value: string) {
    return { authorization: `Bearer ${value}` };
  }

  async function seedSession(ownerUserId: string, trackName: string) {
    return createSession(database, {
      ownerUserId,
      relayDeviceId: null,
      trackName,
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: `recordings/${trackName}.ndjson`,
    });
  }

  describe("sign-in", () => {
    it("refuses a request with no token, with a WWW-Authenticate challenge", async () => {
      const app = await createApp();
      const response = await app.inject({ method: "GET", url: "/api/me" });
      expect(response.statusCode).toBe(401);
      expect(response.headers["www-authenticate"]).toBe("Bearer");
      expect(response.json()).toMatchObject({ error: "request_error" });
    });

    it("refuses a malformed Authorization header", async () => {
      const app = await createApp();
      for (const authorization of ["Basic abc", "Bearer", "Bearer a b"]) {
        const response = await app.inject({
          method: "GET",
          url: "/api/me",
          headers: { authorization },
        });
        expect(response.statusCode).toBe(401);
      }
    });

    it("refuses tokens with a bad signature, issuer, azp, or expiry", async () => {
      const app = await createApp();
      const refused = [
        await token("user_sig", { key: otherKey }),
        await token("user_iss", { issuer: "https://evil.example" }),
        await token("user_azp", { azp: "https://evil.example" }),
        await token("user_noazp", { azp: null }),
        await token("user_exp", { expiresIn: "-1m" }),
        "not.a.jwt",
      ];
      for (const value of refused) {
        const response = await app.inject({
          method: "GET",
          url: "/api/me",
          headers: bearer(value),
        });
        expect(response.statusCode).toBe(401);
        expect(response.headers["www-authenticate"]).toBe(
          'Bearer error="invalid_token"',
        );
      }
    });

    it("refuses an HS256 token signed with the public key", async () => {
      const app = await createApp();
      const jwk = await exportJWK(signingKey.publicKey);
      const secret = new TextEncoder().encode(JSON.stringify(jwk));
      const forged = await new SignJWT({ azp: WEB_ORIGIN })
        .setProtectedHeader({ alg: "HS256", kid: "test-key" })
        .setSubject("user_forged")
        .setIssuer(ISSUER)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(secret);
      const response = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: bearer(forged),
      });
      expect(response.statusCode).toBe(401);
    });

    it("answers 503, not 401, when the signing keys cannot be fetched", async () => {
      const app = await createApp({
        verifier: createJwtVerifier({
          issuer: ISSUER,
          authorizedParties: [WEB_ORIGIN],
          keys: async () => {
            throw new TypeError("fetch failed");
          },
        }),
      });
      const response = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: bearer(await token("user_keys_down")),
      });
      expect(response.statusCode).toBe(503);
    });

    it("checks the token before validating input", async () => {
      const app = await createApp();
      const response = await app.inject({
        method: "GET",
        url: "/api/sessions/not-a-uuid",
      });
      expect(response.statusCode).toBe(401);
    });

    it("refuses every token when sign-in is not configured outside production", async () => {
      const app = await buildServer(
        loadConfig({
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
        }),
        { database },
      );
      apps.push(app);
      const response = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: bearer(await token("user_unconfigured")),
      });
      expect(response.statusCode).toBe(401);
    });

    it("refuses to build in production without sign-in settings", async () => {
      await expect(
        buildServer(
          loadConfig({
            NODE_ENV: "production",
            LOG_LEVEL: "silent",
            DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
          }),
          { database },
        ),
      ).rejects.toThrow(/AUTH_ISSUER and AUTH_AUTHORIZED_PARTIES/);
    });
  });

  describe("the signed-in user", () => {
    it("creates one internal user on first sign-in and never exposes the Clerk subject", async () => {
      const app = await createApp();
      const headers = bearer(await token("user_first_sign_in"));
      const [first, second] = await Promise.all([
        app.inject({ method: "GET", url: "/api/me", headers }),
        app.inject({ method: "GET", url: "/api/me", headers }),
      ]);
      expect(first.statusCode).toBe(200);
      expect(second.json().id).toBe(first.json().id);
      expect(first.json()).toEqual({
        id: expect.any(String),
        locale: null,
        units: null,
        createdAt: expect.any(String),
      });
      expect(first.body).not.toContain("user_first_sign_in");
      const rows = await database
        .select()
        .from(users)
        .where(eq(users.clerkSubject, "user_first_sign_in"));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(first.json().id);
    });

    it("saves locale and units on the user record", async () => {
      const app = await createApp();
      const headers = bearer(await token("user_preferences"));
      const updated = await app.inject({
        method: "PATCH",
        url: "/api/me/preferences",
        headers,
        payload: { locale: "pt-BR" },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toMatchObject({ locale: "pt-BR", units: null });

      await app.inject({
        method: "PATCH",
        url: "/api/me/preferences",
        headers,
        payload: { units: "imperial" },
      });
      const me = await app.inject({ method: "GET", url: "/api/me", headers });
      expect(me.json()).toMatchObject({ locale: "pt-BR", units: "imperial" });
    });

    it("rejects an unknown locale, unknown units, extra fields, or an empty body", async () => {
      const app = await createApp();
      const headers = bearer(await token("user_bad_preferences"));
      for (const payload of [
        { locale: "fr" },
        { units: "furlongs" },
        { locale: "en", theme: "dark" },
        {},
      ]) {
        const response = await app.inject({
          method: "PATCH",
          url: "/api/me/preferences",
          headers,
          payload,
        });
        expect(response.statusCode).toBe(400);
      }
    });

    it("keeps the database's allowed values equal to @pitcrew/core", () => {
      expect([...USER_LOCALES]).toEqual([...APP_LOCALES]);
      expect([...USER_UNIT_SYSTEMS]).toEqual([...UNIT_SYSTEMS]);
    });
  });

  describe("two-tenant isolation", () => {
    it("shows each user only their own sessions and laps", async () => {
      const app = await createApp();
      const aliceHeaders = bearer(await token("user_alice_iso"));
      const bobHeaders = bearer(await token("user_bob_iso"));
      const alice = (
        await app.inject({
          method: "GET",
          url: "/api/me",
          headers: aliceHeaders,
        })
      ).json<{ id: string }>();
      const bob = (
        await app.inject({ method: "GET", url: "/api/me", headers: bobHeaders })
      ).json<{ id: string }>();

      const aliceSession = await seedSession(alice.id, "Spa");
      const bobSession = await seedSession(bob.id, "Monza");
      await createLap(database, {
        ownerUserId: alice.id,
        sessionId: aliceSession.id,
        lapNumber: 2,
        lapTimeSeconds: 137.9,
        fuelUsedLiters: 2.5,
      });
      await createLap(database, {
        ownerUserId: alice.id,
        sessionId: aliceSession.id,
        lapNumber: 1,
        lapTimeSeconds: 138.4,
        fuelUsedLiters: 2.4,
      });

      const aliceList = await app.inject({
        method: "GET",
        url: "/api/sessions",
        headers: aliceHeaders,
      });
      expect(
        aliceList.json().sessions.map((s: { id: string }) => s.id),
      ).toEqual([aliceSession.id]);
      expect(aliceList.json().sessions[0]).toMatchObject({
        trackName: "Spa",
        hasRecording: true,
      });
      expect(aliceList.body).not.toContain("recordings/");

      const aliceLaps = await app.inject({
        method: "GET",
        url: `/api/sessions/${aliceSession.id}/laps`,
        headers: aliceHeaders,
      });
      expect(
        aliceLaps
          .json()
          .laps.map((lap: { lapNumber: number }) => lap.lapNumber),
      ).toEqual([1, 2]);

      for (const url of [
        `/api/sessions/${aliceSession.id}`,
        `/api/sessions/${aliceSession.id}/laps`,
      ]) {
        const response = await app.inject({
          method: "GET",
          url,
          headers: bobHeaders,
        });
        expect(response.statusCode).toBe(404);
      }

      const missing = await app.inject({
        method: "GET",
        url: "/api/sessions/00000000-0000-4000-8000-000000000000",
        headers: bobHeaders,
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toMatchObject({ error: "request_error" });

      const bobOwn = await app.inject({
        method: "GET",
        url: `/api/sessions/${bobSession.id}`,
        headers: bobHeaders,
      });
      expect(bobOwn.statusCode).toBe(200);
    });

    it("lets only the owner delete a session, and deletes its laps with it", async () => {
      const app = await createApp();
      const owner = await createUser(database, "user_delete_owner");
      const ownerHeaders = bearer(await token("user_delete_owner"));
      const otherHeaders = bearer(await token("user_delete_other"));
      const session = await seedSession(owner.id, "Suzuka");
      await createLap(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        lapNumber: 1,
        lapTimeSeconds: 120.1,
        fuelUsedLiters: 2.2,
      });

      const refused = await app.inject({
        method: "DELETE",
        url: `/api/sessions/${session.id}`,
        headers: otherHeaders,
      });
      expect(refused.statusCode).toBe(404);
      const withBody = await app.inject({
        method: "DELETE",
        url: `/api/sessions/${session.id}`,
        headers: ownerHeaders,
        payload: { force: true },
      });
      expect(withBody.statusCode).toBe(400);
      const stillThere = await app.inject({
        method: "GET",
        url: `/api/sessions/${session.id}`,
        headers: ownerHeaders,
      });
      expect(stillThere.statusCode).toBe(200);

      const deleted = await app.inject({
        method: "DELETE",
        url: `/api/sessions/${session.id}`,
        headers: ownerHeaders,
      });
      expect(deleted.statusCode).toBe(204);
      expect(deleted.body).toBe("");
      const gone = await app.inject({
        method: "GET",
        url: `/api/sessions/${session.id}`,
        headers: ownerHeaders,
      });
      expect(gone.statusCode).toBe(404);
      const remainingLaps = await database
        .select()
        .from(laps)
        .where(eq(laps.sessionId, session.id));
      expect(remainingLaps).toHaveLength(0);
    });
  });

  describe("rate limiting", () => {
    it("limits signed-in and refused requests alike", async () => {
      const app = await createApp({
        rateLimit: { max: 2, timeWindow: 60_000 },
      });
      const headers = bearer(await token("user_rate_limited"));
      const statuses: number[] = [];
      for (let i = 0; i < 2; i++) {
        statuses.push(
          (await app.inject({ method: "GET", url: "/api/me", headers }))
            .statusCode,
        );
      }
      statuses.push(
        (await app.inject({ method: "GET", url: "/api/me", headers }))
          .statusCode,
      );
      statuses.push(
        (await app.inject({ method: "GET", url: "/api/me" })).statusCode,
      );
      expect(statuses).toEqual([200, 200, 429, 429]);
    });

    it("does not limit health checks", async () => {
      const app = await createApp({
        rateLimit: { max: 1, timeWindow: 60_000 },
      });
      for (let i = 0; i < 3; i++) {
        const response = await app.inject({ method: "GET", url: "/healthz" });
        expect(response.statusCode).toBe(200);
      }
    });
  });
});
