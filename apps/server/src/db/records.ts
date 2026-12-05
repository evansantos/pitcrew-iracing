import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "./client.js";
import {
  incidents,
  laps,
  pitStops,
  relayDevices,
  sessions,
  shareLinks,
  stints,
  users,
} from "./schema.js";

export async function createUser(db: AppDatabase, clerkSubject: string) {
  const [user] = await db.insert(users).values({ clerkSubject }).returning();
  if (user === undefined) {
    throw new Error("failed to create user");
  }
  return user;
}

export async function createRelayDevice(
  db: AppDatabase,
  ownerUserId: string,
  label: string,
) {
  const [device] = await db
    .insert(relayDevices)
    .values({ ownerUserId, label })
    .returning();
  if (device === undefined) {
    throw new Error("failed to create relay device");
  }
  return device;
}

export async function createSession(
  db: AppDatabase,
  input: {
    ownerUserId: string;
    relayDeviceId: string | null;
    trackName: string;
    carName: string;
    sessionType: string;
    startedAt: Date;
    recordingObjectKey: string | null;
  },
) {
  const [session] = await db.insert(sessions).values(input).returning();
  if (session === undefined) {
    throw new Error("failed to create session");
  }
  return session;
}

export async function createLap(
  db: AppDatabase,
  input: {
    ownerUserId: string;
    sessionId: string;
    lapNumber: number;
    lapTimeSeconds: number;
    fuelUsedLiters: number | null;
  },
) {
  const session = await getSessionForOwner(
    db,
    input.ownerUserId,
    input.sessionId,
  );
  if (session === null) {
    throw new Error("session not found");
  }
  const [lap] = await db.insert(laps).values(input).returning();
  if (lap === undefined) {
    throw new Error("failed to create lap");
  }
  return lap;
}

export async function createStint(
  db: AppDatabase,
  input: {
    ownerUserId: string;
    sessionId: string;
    stintNumber: number;
    startedOnLap: number;
  },
) {
  const session = await getSessionForOwner(
    db,
    input.ownerUserId,
    input.sessionId,
  );
  if (session === null) {
    throw new Error("session not found");
  }
  const [stint] = await db.insert(stints).values(input).returning();
  if (stint === undefined) {
    throw new Error("failed to create stint");
  }
  return stint;
}

export async function createPitStop(
  db: AppDatabase,
  input: {
    ownerUserId: string;
    sessionId: string;
    lapNumber: number;
    pitInAt: Date;
    fuelAddedLiters: number | null;
  },
) {
  const session = await getSessionForOwner(
    db,
    input.ownerUserId,
    input.sessionId,
  );
  if (session === null) {
    throw new Error("session not found");
  }
  const [stop] = await db.insert(pitStops).values(input).returning();
  if (stop === undefined) {
    throw new Error("failed to create pit stop");
  }
  return stop;
}

export async function createIncident(
  db: AppDatabase,
  input: {
    ownerUserId: string;
    sessionId: string;
    lapNumber: number;
    incidentType: string;
    occurredAt: Date;
  },
) {
  const session = await getSessionForOwner(
    db,
    input.ownerUserId,
    input.sessionId,
  );
  if (session === null) {
    throw new Error("session not found");
  }
  const [incident] = await db.insert(incidents).values(input).returning();
  if (incident === undefined) {
    throw new Error("failed to create incident");
  }
  return incident;
}

export async function createShareLink(
  db: AppDatabase,
  input: { ownerUserId: string; sessionId: string; token: string },
) {
  const session = await getSessionForOwner(
    db,
    input.ownerUserId,
    input.sessionId,
  );
  if (session === null) {
    throw new Error("session not found");
  }
  const [link] = await db.insert(shareLinks).values(input).returning();
  if (link === undefined) {
    throw new Error("failed to create share link");
  }
  return link;
}

export async function listSessionsForOwner(
  db: AppDatabase,
  ownerUserId: string,
) {
  return db
    .select()
    .from(sessions)
    .where(eq(sessions.ownerUserId, ownerUserId));
}

export async function getSessionForOwner(
  db: AppDatabase,
  ownerUserId: string,
  sessionId: string,
) {
  const [session] = await db
    .select()
    .from(sessions)
    .where(
      and(eq(sessions.ownerUserId, ownerUserId), eq(sessions.id, sessionId)),
    );
  return session ?? null;
}

export async function listLapsForOwner(
  db: AppDatabase,
  ownerUserId: string,
  sessionId: string,
) {
  return db
    .select()
    .from(laps)
    .where(
      and(eq(laps.ownerUserId, ownerUserId), eq(laps.sessionId, sessionId)),
    );
}

export async function getRecordingForOwner(
  db: AppDatabase,
  ownerUserId: string,
  sessionId: string,
) {
  const session = await getSessionForOwner(db, ownerUserId, sessionId);
  if (session?.recordingObjectKey == null) {
    return null;
  }
  return { sessionId: session.id, objectKey: session.recordingObjectKey };
}

export async function listShareLinksForOwner(
  db: AppDatabase,
  ownerUserId: string,
) {
  return db
    .select()
    .from(shareLinks)
    .where(eq(shareLinks.ownerUserId, ownerUserId));
}

export async function getShareLinkForOwner(
  db: AppDatabase,
  ownerUserId: string,
  shareLinkId: string,
) {
  const [link] = await db
    .select()
    .from(shareLinks)
    .where(
      and(
        eq(shareLinks.ownerUserId, ownerUserId),
        eq(shareLinks.id, shareLinkId),
      ),
    );
  return link ?? null;
}

export async function listRelayDevicesForOwner(
  db: AppDatabase,
  ownerUserId: string,
) {
  return db
    .select()
    .from(relayDevices)
    .where(eq(relayDevices.ownerUserId, ownerUserId));
}

export async function listStintsForOwner(
  db: AppDatabase,
  ownerUserId: string,
  sessionId: string,
) {
  return db
    .select()
    .from(stints)
    .where(
      and(eq(stints.ownerUserId, ownerUserId), eq(stints.sessionId, sessionId)),
    );
}

export async function listPitStopsForOwner(
  db: AppDatabase,
  ownerUserId: string,
  sessionId: string,
) {
  return db
    .select()
    .from(pitStops)
    .where(
      and(
        eq(pitStops.ownerUserId, ownerUserId),
        eq(pitStops.sessionId, sessionId),
      ),
    );
}

export async function listIncidentsForOwner(
  db: AppDatabase,
  ownerUserId: string,
  sessionId: string,
) {
  return db
    .select()
    .from(incidents)
    .where(
      and(
        eq(incidents.ownerUserId, ownerUserId),
        eq(incidents.sessionId, sessionId),
      ),
    );
}
