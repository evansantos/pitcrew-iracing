import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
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
  getRecordingForOwner,
  getSessionForOwner,
  getShareLinkForOwner,
  listIncidentsForOwner,
  listLapsForOwner,
  listPitStopsForOwner,
  listRelayDevicesForOwner,
  listSessionsForOwner,
  listShareLinksForOwner,
  listStintsForOwner,
} from "./records.js";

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
      token: "alice-token",
    });
    const bobLink = await createShareLink(database, {
      ownerUserId: bob.id,
      sessionId: bobSession.id,
      token: "bob-token",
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
    expect(
      (await listShareLinksForOwner(database, alice.id)).map(
        (link) => link.token,
      ),
    ).not.toContain("bob-token");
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
  });
});
