import { createHash } from "node:crypto";
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AppDatabase, openDatabase } from "./client.js";
import { migrateDatabase } from "./migrate.js";
import {
  createIncident,
  createLap,
  createPitStop,
  createRelayDevice,
  createSession,
  createShareLink,
  createStint,
  createUser,
  findShareLinkByToken,
  getRecordingForOwner,
  getSessionForOwner,
  getShareLinkForOwner,
  hashShareToken,
  listIncidentsForOwner,
  listLapsForOwner,
  listPitStopsForOwner,
  listRelayDevicesForOwner,
  listSessionsForOwner,
  listShareLinksForOwner,
  listStintsForOwner,
} from "./records.js";
import {
  incidents,
  laps,
  pitStops,
  relayDevices,
  sessions,
  shareLinks,
  stints,
} from "./schema.js";

describe("owner-scoped records", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let database: AppDatabase;
  let close: () => Promise<void> = async () => {};

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const databaseUrl = container.getConnectionUri();
    await migrateDatabase(databaseUrl);
    const opened = openDatabase(databaseUrl);
    database = opened.db;
    close = opened.close;
  }, 120_000);

  afterAll(async () => {
    await close();
    await container?.stop();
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
    const aliceLink = await createShareLink(database, {
      ownerUserId: alice.id,
      sessionId: aliceSession.id,
    });
    const bobLink = await createShareLink(database, {
      ownerUserId: bob.id,
      sessionId: bobSession.id,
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
    expect(JSON.stringify(aliceLinks)).not.toContain(bobLink.token);
    expect(aliceLinks[0]?.tokenHash).toBe(hashShareToken(aliceLink.token));
    expect(aliceLinks[0]?.tokenHash).not.toBe(aliceLink.token);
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

  it("stores only the hash of a share-link token and looks it up by that hash", async () => {
    const owner = await createUser(database, "clerk_share");
    const session = await createSession(database, {
      ownerUserId: owner.id,
      relayDeviceId: null,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-03T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const created = await createShareLink(database, {
      ownerUserId: owner.id,
      sessionId: session.id,
    });
    const stored = await getShareLinkForOwner(database, owner.id, created.id);

    expect(created.token).toHaveLength(43);
    expect(stored?.tokenHash).toBe(
      createHash("sha256").update(created.token).digest("hex"),
    );
    expect(JSON.stringify(stored)).not.toContain(created.token);
    expect((await findShareLinkByToken(database, created.token))?.id).toBe(
      created.id,
    );
    expect(await findShareLinkByToken(database, "not-the-token")).toBeNull();

    await database
      .update(shareLinks)
      .set({ revokedAt: new Date("2026-06-03T13:00:00.000Z") })
      .where(eq(shareLinks.id, created.id));
    expect(await findShareLinkByToken(database, created.token)).toBeNull();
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
