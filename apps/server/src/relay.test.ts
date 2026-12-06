import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "./app.js";
import type { AuthVerifier } from "./auth.js";
import { InvalidTokenError } from "./auth.js";
import { loadConfig } from "./config.js";
import type { AppDatabase } from "./db/client.js";
import {
  authenticateRelayToken,
  canRelayPublishToSession,
  createPairingCode,
  createSession,
  generatePairingCode,
  hashPairingCode,
  normalizePairingCode,
  PAIRING_CODE_TTL_MS,
  redeemPairingCode,
} from "./db/records.js";
import { relayDevices, relayPairingCodes } from "./db/schema.js";
import { startTestDatabase } from "./db/test-database.js";

/** Accepts `user:<subject>` so tests can sign in as anyone. */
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

describe("relay pairing", () => {
  let database: AppDatabase;
  let closeDatabase: () => Promise<void> = async () => {};
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    const test = await startTestDatabase();
    database = test.db;
    closeDatabase = test.close;
  }, 120_000);

  afterEach(async () => {
    await Promise.all(apps.splice(0).map(async (app) => app.close()));
  });

  afterAll(async () => {
    await closeDatabase();
  });

  async function createApp(
    options: { pairLimit?: number; apiLimit?: number } = {},
  ) {
    const app = await buildServer(
      loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
      }),
      {
        database,
        verifier: testVerifier,
        ...(options.pairLimit === undefined
          ? {}
          : {
              relayPairRateLimit: {
                max: options.pairLimit,
                timeWindow: 60_000,
              },
            }),
        ...(options.apiLimit === undefined
          ? {}
          : { apiRateLimit: { max: options.apiLimit, timeWindow: 60_000 } }),
      },
    );
    apps.push(app);
    return app;
  }

  async function signedInUserId(app: FastifyInstance, subject: string) {
    const response = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: bearer(`user.${subject}`),
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ id: string }>().id;
  }

  async function newCode(app: FastifyInstance, subject: string) {
    const response = await app.inject({
      method: "POST",
      url: "/api/relay/pairing-codes",
      headers: bearer(`user.${subject}`),
    });
    expect(response.statusCode).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json<{ code: string; expiresAt: string }>();
  }

  async function pair(app: FastifyInstance, code: string, label = "Rig PC") {
    return app.inject({
      method: "POST",
      url: "/relay/pair",
      payload: { code, label },
    });
  }

  async function pairDevice(app: FastifyInstance, subject: string) {
    const { code } = await newCode(app, subject);
    const response = await pair(app, code);
    expect(response.statusCode).toBe(201);
    return response.json<{ deviceId: string; token: string }>();
  }

  describe("codes", () => {
    it("are eight unambiguous characters, shown as XXXX-XXXX", () => {
      for (let i = 0; i < 200; i += 1) {
        expect(generatePairingCode()).toMatch(
          /^[ABCDEFGHJKMNPQRSTVWXYZ2-9]{4}-[ABCDEFGHJKMNPQRSTVWXYZ2-9]{4}$/,
        );
      }
    });

    it("match regardless of case, spaces and dashes", () => {
      expect(normalizePairingCode(" abcd-ef23 ")).toBe("ABCDEF23");
      expect(hashPairingCode("abcd ef23")).toBe(hashPairingCode("ABCD-EF23"));
    });

    it("are stored only as a hash", async () => {
      const app = await createApp();
      const { code } = await newCode(app, "user_hash");
      const stored = await database
        .select()
        .from(relayPairingCodes)
        .where(eq(relayPairingCodes.codeHash, hashPairingCode(code)));
      expect(stored).toHaveLength(1);
      expect(JSON.stringify(stored)).not.toContain(normalizePairingCode(code));
    });

    it("need a signed-in user to create", async () => {
      const app = await createApp();
      const response = await app.inject({
        method: "POST",
        url: "/api/relay/pairing-codes",
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe("pairing", () => {
    it("trades a code for a device token that works on /relay/me", async () => {
      const app = await createApp();
      const userId = await signedInUserId(app, "user_round_trip");
      const { code } = await newCode(app, "user_round_trip");

      const paired = await pair(app, code.toLowerCase(), "  Rig PC  ");
      expect(paired.statusCode).toBe(201);
      expect(paired.headers["cache-control"]).toBe("no-store");
      const { deviceId, token } = paired.json<{
        deviceId: string;
        token: string;
      }>();
      expect(token).toMatch(/^pcr_[A-Za-z0-9_-]{43}$/);

      const [stored] = await database
        .select()
        .from(relayDevices)
        .where(eq(relayDevices.id, deviceId));
      expect(stored?.ownerUserId).toBe(userId);
      expect(stored?.label).toBe("Rig PC");
      expect(stored?.tokenHash).not.toBe(token);
      expect(stored?.tokenHash).toMatch(/^[0-9a-f]{64}$/);

      const me = await app.inject({
        method: "GET",
        url: "/relay/me",
        headers: bearer(token),
      });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({
        id: deviceId,
        label: "Rig PC",
        revokedAt: null,
      });
      expect(
        me.json<{ lastUsedAt: string | null }>().lastUsedAt,
      ).not.toBeNull();
      expect(me.body).not.toContain("tokenHash");
    });

    it("refuses a code a second time", async () => {
      const app = await createApp();
      const { code } = await newCode(app, "user_twice");
      expect((await pair(app, code)).statusCode).toBe(201);
      const second = await pair(app, code);
      expect(second.statusCode).toBe(400);
      expect(second.json()).toMatchObject({ error: "request_error" });
    });

    it("lets only one of two simultaneous redemptions win", async () => {
      const app = await createApp();
      const { code } = await newCode(app, "user_race");
      const results = await Promise.all([
        redeemPairingCode(database, { code, label: "A" }),
        redeemPairingCode(database, { code, label: "B" }),
      ]);
      expect(results.filter((result) => result !== null)).toHaveLength(1);
    });

    it("refuses an expired code", async () => {
      const app = await createApp();
      const userId = await signedInUserId(app, "user_expired");
      const issued = new Date(Date.now() - PAIRING_CODE_TTL_MS - 1000);
      const { code } = await createPairingCode(database, userId, issued);
      expect((await pair(app, code)).statusCode).toBe(400);
    });

    it("refuses an unknown code and a bad label", async () => {
      const app = await createApp();
      expect((await pair(app, "ZZZZ-ZZZZ")).statusCode).toBe(400);
      const { code } = await newCode(app, "user_label");
      expect((await pair(app, code, "   ")).statusCode).toBe(400);
      expect((await pair(app, code, "x".repeat(65))).statusCode).toBe(400);
      // A refused label does not spend the code.
      expect((await pair(app, code)).statusCode).toBe(201);
    });

    it("is rate limited per client", async () => {
      const app = await createApp({ pairLimit: 2 });
      expect((await pair(app, "AAAA-AAAA")).statusCode).toBe(400);
      expect((await pair(app, "AAAA-AAAA")).statusCode).toBe(400);
      const limited = await pair(app, "AAAA-AAAA");
      expect(limited.statusCode).toBe(429);
    });
  });

  describe("relay tokens", () => {
    it("are required on relay routes", async () => {
      const app = await createApp();
      for (const headers of [
        {},
        bearer("pcr_short"),
        bearer(`pcr_${"A".repeat(43)}`),
        bearer("user.user_not_a_relay"),
      ]) {
        const response = await app.inject({
          method: "GET",
          url: "/relay/me",
          headers,
        });
        expect(response.statusCode).toBe(401);
        expect(response.headers["www-authenticate"]).toBe(
          'Bearer realm="relay"',
        );
      }
    });

    it("are not accepted on signed-in routes", async () => {
      const app = await createApp();
      const { token } = await pairDevice(app, "user_cross");
      const response = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: bearer(token),
      });
      expect(response.statusCode).toBe(401);
    });

    it("stop working once the owner revokes the device", async () => {
      const app = await createApp();
      const { deviceId, token } = await pairDevice(app, "user_revoke");

      const revoke = await app.inject({
        method: "DELETE",
        url: `/api/relay/devices/${deviceId}`,
        headers: bearer("user.user_revoke"),
      });
      expect(revoke.statusCode).toBe(204);
      const again = await app.inject({
        method: "DELETE",
        url: `/api/relay/devices/${deviceId}`,
        headers: bearer("user.user_revoke"),
      });
      expect(again.statusCode).toBe(204);

      const me = await app.inject({
        method: "GET",
        url: "/relay/me",
        headers: bearer(token),
      });
      expect(me.statusCode).toBe(401);
      expect(await authenticateRelayToken(database, token)).toBeNull();

      const list = await app.inject({
        method: "GET",
        url: "/api/relay/devices",
        headers: bearer("user.user_revoke"),
      });
      const [device] = list.json<{
        devices: { id: string; revokedAt: string | null }[];
      }>().devices;
      expect(device?.id).toBe(deviceId);
      expect(device?.revokedAt).not.toBeNull();
    });
  });

  describe("two users", () => {
    it("see and revoke only their own devices", async () => {
      const app = await createApp();
      const alice = await pairDevice(app, "user_alice_relay");
      await pairDevice(app, "user_bob_relay");

      const list = await app.inject({
        method: "GET",
        url: "/api/relay/devices",
        headers: bearer("user.user_bob_relay"),
      });
      const devices = list.json<{ devices: { id: string }[] }>().devices;
      expect(devices).toHaveLength(1);
      expect(devices.map((device) => device.id)).not.toContain(alice.deviceId);
      expect(list.body).not.toContain("tokenHash");

      const revoke = await app.inject({
        method: "DELETE",
        url: `/api/relay/devices/${alice.deviceId}`,
        headers: bearer("user.user_bob_relay"),
      });
      expect(revoke.statusCode).toBe(404);
      const me = await app.inject({
        method: "GET",
        url: "/relay/me",
        headers: bearer(alice.token),
      });
      expect(me.statusCode).toBe(200);
    });

    it("can each publish only to their own sessions", async () => {
      const app = await createApp();
      const aliceId = await signedInUserId(app, "user_alice_pub");
      const bobId = await signedInUserId(app, "user_bob_pub");
      const alice = await pairDevice(app, "user_alice_pub");
      const device = await authenticateRelayToken(database, alice.token);
      expect(device?.ownerUserId).toBe(aliceId);
      if (device === null) {
        return;
      }

      const session = (ownerUserId: string) =>
        createSession(database, {
          ownerUserId,
          relayDeviceId: null,
          trackName: "Spa",
          carName: "GT3",
          sessionType: "race",
          startedAt: new Date("2026-06-01T12:00:00.000Z"),
          recordingObjectKey: null,
        });
      const own = await session(aliceId);
      const other = await session(bobId);

      expect(await canRelayPublishToSession(database, device, own.id)).toBe(
        true,
      );
      expect(await canRelayPublishToSession(database, device, other.id)).toBe(
        false,
      );
      expect(
        await canRelayPublishToSession(
          database,
          { ...device, revokedAt: new Date() },
          own.id,
        ),
      ).toBe(false);
    });
  });
});
