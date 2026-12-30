import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDatabase } from "./client.js";
import {
  countActiveShareLinksForOwner,
  createIncident,
  createLap,
  createPitStop,
  createRelayDevice,
  createSession,
  createShareLink,
  createStint,
  createUser,
  endOwnedSession,
  findActiveShareLinkByCode,
  findActiveShareLinkById,
  generateShareCode,
  getRecordingForOwner,
  getSessionForOwner,
  getShareLinkForOwner,
  hashShareCode,
  lastLapNumberForOwner,
  listIncidentsForOwner,
  listLapsForOwner,
  listPitStopsForOwner,
  listRelayDevicesForOwner,
  listSessionsForOwner,
  listShareLinksForOwner,
  listStintsForOwner,
  normalizeShareCode,
  recordLapOnce,
  revokeShareLinkForOwner,
  SHARE_CODE,
} from "./records.js";
import {
  incidents,
  laps,
  pitStops,
  relayDevices,
  sessions,
  stints,
} from "./schema.js";
import { startTestDatabase } from "./test-database.js";

describe("owner-scoped records", () => {
  let database: AppDatabase;
  let close: () => Promise<void> = async () => {};

  beforeAll(async () => {
    const test = await startTestDatabase();
    database = test.db;
    close = test.close;
  }, 120_000);

  afterAll(async () => {
    await close();
  });

  it("does not let one user read another user's sessions, laps, recordings, or share links", async () => {
    const alice = await createUser(database, "clerk_alice");
    const bob = await createUser(database, "clerk_bob");
    const aliceDevice = await createRelayDevice(
      database,
      alice.id,
      "alice-rig",
    );
    const bobDevice = await createRelayDevice(database, bob.id, "bob-rig");
    const startedAt = new Date("2026-06-01T12:00:00.000Z");

    const aliceSession = await createSession(database, {
      ownerUserId: alice.id,
      relayDeviceId: aliceDevice.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt,
      recordingObjectKey: "recordings/alice/stint.ndjson",
    });
    const bobSession = await createSession(database, {
      ownerUserId: bob.id,
      relayDeviceId: bobDevice.id,
      trackName: "Monza",
      carName: "GT3",
      sessionType: "race",
      startedAt,
      recordingObjectKey: "recordings/bob/stint.ndjson",
    });

    await createLap(database, {
      ownerUserId: alice.id,
      sessionId: aliceSession.id,
      lapNumber: 1,
      lapTimeSeconds: 118.2,
      fuelUsedLiters: 2.4,
    });
    await createLap(database, {
      ownerUserId: bob.id,
      sessionId: bobSession.id,
      lapNumber: 1,
      lapTimeSeconds: 108.4,
      fuelUsedLiters: 2.6,
    });
    await createStint(database, {
      ownerUserId: bob.id,
      sessionId: bobSession.id,
      stintNumber: 1,
      startedOnLap: 1,
    });
    await createPitStop(database, {
      ownerUserId: bob.id,
      sessionId: bobSession.id,
      lapNumber: 12,
      pitInAt: startedAt,
      fuelAddedLiters: 20,
    });
    await createIncident(database, {
      ownerUserId: bob.id,
      sessionId: bobSession.id,
      lapNumber: 4,
      incidentType: "offtrack",
      occurredAt: startedAt,
    });
    const linkLimits = {
      expiresAt: new Date(Date.now() + 3_600_000),
      maxViewers: 10,
    };
    const aliceLink = await createShareLink(database, {
      ownerUserId: alice.id,
      sessionId: aliceSession.id,
      ...linkLimits,
    });
    const bobLink = await createShareLink(database, {
      ownerUserId: bob.id,
      sessionId: bobSession.id,
      ...linkLimits,
    });

    const aliceSessions = await listSessionsForOwner(database, alice.id);
    expect(aliceSessions.map((session) => session.id)).toEqual([
      aliceSession.id,
    ]);
    expect(
      await getSessionForOwner(database, alice.id, bobSession.id),
    ).toBeNull();
    expect(await listLapsForOwner(database, alice.id, bobSession.id)).toEqual(
      [],
    );
    expect(
      await listLapsForOwner(database, alice.id, aliceSession.id),
    ).toHaveLength(1);
    expect(
      await getRecordingForOwner(database, alice.id, bobSession.id),
    ).toBeNull();
    expect(
      await getRecordingForOwner(database, alice.id, aliceSession.id),
    ).toEqual({
      sessionId: aliceSession.id,
      objectKey: "recordings/alice/stint.ndjson",
    });
    expect(
      await getShareLinkForOwner(database, alice.id, bobLink.id),
    ).toBeNull();
    expect(
      (await listShareLinksForOwner(database, alice.id)).map((link) => link.id),
    ).toEqual([aliceLink.id]);
    const aliceLinks = await listShareLinksForOwner(database, alice.id);
    expect(JSON.stringify(aliceLinks)).not.toContain(bobLink.code);
    expect(aliceLinks[0]?.tokenHash).toBe(hashShareCode(aliceLink.code));
    expect(aliceLinks[0]?.tokenHash).not.toBe(aliceLink.code);
    expect(
      await revokeShareLinkForOwner(database, alice.id, bobLink.id),
    ).toBeNull();
    expect(await findActiveShareLinkById(database, bobLink.id)).not.toBeNull();
    expect(await listRelayDevicesForOwner(database, alice.id)).toHaveLength(1);
    expect((await listRelayDevicesForOwner(database, alice.id))[0]?.label).toBe(
      "alice-rig",
    );
    expect(await listStintsForOwner(database, alice.id, bobSession.id)).toEqual(
      [],
    );
    expect(
      await listPitStopsForOwner(database, alice.id, bobSession.id),
    ).toEqual([]);
    expect(
      await listIncidentsForOwner(database, alice.id, bobSession.id),
    ).toEqual([]);
    await expect(
      createLap(database, {
        ownerUserId: alice.id,
        sessionId: bobSession.id,
        lapNumber: 2,
        lapTimeSeconds: 119,
        fuelUsedLiters: null,
      }),
    ).rejects.toThrow(/session not found/);
    await expect(
      createSession(database, {
        ownerUserId: alice.id,
        relayDeviceId: bobDevice.id,
        trackName: "Spa",
        carName: "GT3",
        sessionType: "race",
        startedAt,
        recordingObjectKey: null,
      }),
    ).rejects.toThrow(/relay device not found/);
  });

  it("rejects cross-owner rows in the database", async () => {
    const alice = await createUser(database, "clerk_alice_db");
    const bob = await createUser(database, "clerk_bob_db");
    const bobDevice = await createRelayDevice(database, bob.id, "bob-db-rig");
    const bobSession = await createSession(database, {
      ownerUserId: bob.id,
      relayDeviceId: bobDevice.id,
      trackName: "Monza",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-02T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const child = {
      ownerUserId: alice.id,
      sessionId: bobSession.id,
    };

    await expect(
      database.insert(sessions).values({
        ownerUserId: alice.id,
        relayDeviceId: bobDevice.id,
        trackName: "Spa",
        carName: "GT3",
        sessionType: "race",
        startedAt: new Date("2026-06-02T12:00:00.000Z"),
      }),
    ).rejects.toThrow();
    await expect(
      database.insert(laps).values({
        ...child,
        lapNumber: 1,
        lapTimeSeconds: 100,
      }),
    ).rejects.toThrow();
    await expect(
      database.insert(stints).values({
        ...child,
        stintNumber: 1,
        startedOnLap: 1,
      }),
    ).rejects.toThrow();
    await expect(
      database.insert(pitStops).values({
        ...child,
        lapNumber: 1,
        pitInAt: new Date("2026-06-02T12:00:00.000Z"),
      }),
    ).rejects.toThrow();
    await expect(
      database.insert(incidents).values({
        ...child,
        lapNumber: 1,
        incidentType: "offtrack",
        occurredAt: new Date("2026-06-02T12:00:00.000Z"),
      }),
    ).rejects.toThrow();
  });

  describe("share links", () => {
    async function ownerSession(subject: string) {
      const owner = await createUser(database, subject);
      const session = await createSession(database, {
        ownerUserId: owner.id,
        relayDeviceId: null,
        trackName: "Spa",
        carName: "GT3",
        sessionType: "race",
        startedAt: new Date("2026-06-03T12:00:00.000Z"),
        recordingObjectKey: null,
      });
      return { owner, session };
    }

    const inAnHour = () => new Date(Date.now() + 3_600_000);

    it("makes legacy-style codes: 6 characters with no 0, O, 1 or I", () => {
      const codes = Array.from({ length: 500 }, generateShareCode);
      for (const code of codes) {
        expect(code).toMatch(SHARE_CODE);
        expect(code).not.toMatch(/[01IO]/);
      }
      expect(new Set(codes).size).toBeGreaterThan(490);
      expect(normalizeShareCode(" ab2cd3 ")).toBe("AB2CD3");
      expect(normalizeShareCode("AB0CD3")).toBeNull();
      expect(normalizeShareCode("ABCDEFG")).toBeNull();
    });

    it("stores only the hash of a code and looks it up by that hash", async () => {
      const { owner, session } = await ownerSession("clerk_share");
      const created = await createShareLink(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        expiresAt: inAnHour(),
        maxViewers: 10,
      });
      const stored = await getShareLinkForOwner(database, owner.id, created.id);

      expect(created.code).toMatch(SHARE_CODE);
      expect(stored?.tokenHash).toBe(
        createHash("sha256").update(created.code).digest("hex"),
      );
      expect(JSON.stringify(stored)).not.toContain(created.code);
      expect(
        (await findActiveShareLinkByCode(database, created.code))?.id,
      ).toBe(created.id);
      const other = created.code === "AAAAAA" ? "BBBBBB" : "AAAAAA";
      expect(await findActiveShareLinkByCode(database, other)).toBeNull();
    });

    it("stops resolving a link once it is revoked, expired or its session ends", async () => {
      const { owner, session } = await ownerSession("clerk_share_end");
      const make = (expiresAt = inAnHour()) =>
        createShareLink(database, {
          ownerUserId: owner.id,
          sessionId: session.id,
          expiresAt,
          maxViewers: 10,
        });

      const revoked = await make();
      expect(
        await revokeShareLinkForOwner(database, owner.id, revoked.id),
      ).toBe("revoked");
      expect(
        await revokeShareLinkForOwner(database, owner.id, revoked.id),
      ).toBe("already");
      expect(
        await findActiveShareLinkByCode(database, revoked.code),
      ).toBeNull();
      expect(await findActiveShareLinkById(database, revoked.id)).toBeNull();

      const expired = await make(new Date(Date.now() - 1));
      expect(
        await findActiveShareLinkByCode(database, expired.code),
      ).toBeNull();

      const live = await make();
      expect(await countActiveShareLinksForOwner(database, owner.id)).toBe(1);
      await database
        .update(sessions)
        .set({ endedAt: new Date() })
        .where(eq(sessions.id, session.id));
      expect(await findActiveShareLinkByCode(database, live.code)).toBeNull();
      expect(await findActiveShareLinkById(database, live.id)).toBeNull();
      expect(await countActiveShareLinksForOwner(database, owner.id)).toBe(0);
    });

    it("keeps the viewer cap between 1 and 25", async () => {
      const { owner, session } = await ownerSession("clerk_share_cap");
      for (const maxViewers of [0, 26]) {
        await expect(
          createShareLink(database, {
            ownerUserId: owner.id,
            sessionId: session.id,
            expiresAt: inAnHour(),
            maxViewers,
          }),
        ).rejects.toThrow();
      }
    });

    it("lists one session's links, newest first", async () => {
      const { owner, session } = await ownerSession("clerk_share_list");
      const other = await createSession(database, {
        ownerUserId: owner.id,
        relayDeviceId: null,
        trackName: "Monza",
        carName: "GT3",
        sessionType: "race",
        startedAt: new Date("2026-06-04T12:00:00.000Z"),
        recordingObjectKey: null,
      });
      const first = await createShareLink(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        expiresAt: inAnHour(),
        maxViewers: 5,
      });
      await createShareLink(database, {
        ownerUserId: owner.id,
        sessionId: other.id,
        expiresAt: inAnHour(),
        maxViewers: 5,
      });
      const second = await createShareLink(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        expiresAt: inAnHour(),
        maxViewers: 5,
      });

      const links = await listShareLinksForOwner(
        database,
        owner.id,
        session.id,
      );
      expect(links.map((link) => link.id)).toEqual([second.id, first.id]);
    });
  });

  it("rejects lap, fuel, and stint values that break the checks", async () => {
    const owner = await createUser(database, "clerk_checks");
    const session = await createSession(database, {
      ownerUserId: owner.id,
      relayDeviceId: null,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-04T12:00:00.000Z"),
      recordingObjectKey: null,
    });

    await expect(
      createLap(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        lapNumber: 1,
        lapTimeSeconds: 0,
        fuelUsedLiters: 1,
      }),
    ).rejects.toThrow();
    await expect(
      createLap(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        lapNumber: -1,
        lapTimeSeconds: 90,
        fuelUsedLiters: 1,
      }),
    ).rejects.toThrow();
    await expect(
      createLap(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        lapNumber: 1,
        lapTimeSeconds: 90,
        fuelUsedLiters: -0.1,
      }),
    ).rejects.toThrow();
    await expect(
      createPitStop(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        lapNumber: 3,
        pitInAt: new Date("2026-06-04T12:10:00.000Z"),
        fuelAddedLiters: -1,
      }),
    ).rejects.toThrow();
    await expect(
      createStint(database, {
        ownerUserId: owner.id,
        sessionId: session.id,
        stintNumber: 1,
        startedOnLap: 5,
        endedOnLap: 4,
      }),
    ).rejects.toThrow();
  });

  it("keeps the first recorded row for a lap and reports the last lap", async () => {
    const owner = await createUser(database, "clerk_lap_once");
    const other = await createUser(database, "clerk_lap_once_other");
    const session = await createSession(database, {
      ownerUserId: owner.id,
      relayDeviceId: null,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-05T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    expect(await lastLapNumberForOwner(database, owner.id, session.id)).toBe(
      null,
    );
    const input = {
      ownerUserId: owner.id,
      sessionId: session.id,
      lapNumber: 6,
      lapTimeSeconds: 88.2,
      fuelUsedLiters: null,
    };
    expect(await recordLapOnce(database, input)).not.toBeNull();
    expect(
      await recordLapOnce(database, { ...input, lapTimeSeconds: 99 }),
    ).toBeNull();
    await recordLapOnce(database, { ...input, lapNumber: 4 });
    const rows = await listLapsForOwner(database, owner.id, session.id);
    expect(rows.map((lap) => [lap.lapNumber, lap.lapTimeSeconds])).toEqual([
      [4, 88.2],
      [6, 88.2],
    ]);
    expect(await lastLapNumberForOwner(database, owner.id, session.id)).toBe(6);
    expect(await lastLapNumberForOwner(database, other.id, session.id)).toBe(
      null,
    );
    await expect(
      recordLapOnce(database, { ...input, ownerUserId: other.id }),
    ).rejects.toThrow(/session not found/);
  });

  it("keeps the first endedAt when a session is ended again", async () => {
    const owner = await createUser(database, "clerk_end_once");
    const device = await createRelayDevice(database, owner.id, "rig");
    const session = await createSession(database, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const firstEndedAt = new Date("2026-06-01T13:00:00.000Z");
    await endOwnedSession(database, owner.id, session.id, firstEndedAt);
    await endOwnedSession(
      database,
      owner.id,
      session.id,
      new Date("2026-06-01T14:00:00.000Z"),
    );
    const stored = await getSessionForOwner(database, owner.id, session.id);
    expect(stored?.endedAt?.getTime()).toBe(firstEndedAt.getTime());
  });

  it("clears only the relay device when that device is deleted", async () => {
    const owner = await createUser(database, "clerk_device_delete");
    const device = await createRelayDevice(database, owner.id, "rig");
    const session = await createSession(database, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-05T12:00:00.000Z"),
      recordingObjectKey: null,
    });

    await database.delete(relayDevices).where(eq(relayDevices.id, device.id));
    const stored = await getSessionForOwner(database, owner.id, session.id);

    expect(stored?.relayDeviceId).toBeNull();
    expect(stored?.ownerUserId).toBe(owner.id);
  });
});
