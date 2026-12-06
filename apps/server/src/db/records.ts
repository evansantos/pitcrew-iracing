import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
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

/**
 * The internal user for a Clerk subject, created on first sign-in. Safe when
 * two first requests race: the unique subject makes one insert a no-op.
 */
export async function findOrCreateUserBySubject(
  db: AppDatabase,
  clerkSubject: string,
) {
  const existing = await findUserBySubject(db, clerkSubject);
  if (existing !== null) {
    return existing;
  }
  await db
    .insert(users)
    .values({ clerkSubject })
    .onConflictDoNothing({ target: users.clerkSubject });
  const created = await findUserBySubject(db, clerkSubject);
  if (created === null) {
    throw new Error("failed to create user");
  }
  return created;
}

async function findUserBySubject(db: AppDatabase, clerkSubject: string) {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.clerkSubject, clerkSubject));
  return user ?? null;
}

export async function updateUserPreferences(
  db: AppDatabase,
  userId: string,
  preferences: Partial<Pick<typeof users.$inferInsert, "locale" | "units">>,
) {
  const [user] = await db
    .update(users)
    .set(preferences)
    .where(eq(users.id, userId))
    .returning();
  if (user === undefined) {
    throw new Error("user not found");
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
  if (input.relayDeviceId !== null) {
    const [device] = await db
      .select()
      .from(relayDevices)
      .where(
        and(
          eq(relayDevices.id, input.relayDeviceId),
          eq(relayDevices.ownerUserId, input.ownerUserId),
        ),
      );
    if (device === undefined) {
      throw new Error("relay device not found");
    }
  }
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
    endedOnLap?: number | null;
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

export function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createShareLink(
  db: AppDatabase,
  input: { ownerUserId: string; sessionId: string },
) {
  const session = await getSessionForOwner(
    db,
    input.ownerUserId,
    input.sessionId,
  );
  if (session === null) {
    throw new Error("session not found");
  }
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashShareToken(token);
  const [link] = await db
    .insert(shareLinks)
    .values({
      ownerUserId: input.ownerUserId,
      sessionId: input.sessionId,
      tokenHash,
    })
    .returning();
  if (link === undefined) {
    throw new Error("failed to create share link");
  }
  return { ...link, token };
}

/** Public lookup. A revoked link no longer resolves. */
export async function findShareLinkByToken(db: AppDatabase, token: string) {
  const [link] = await db
    .select()
    .from(shareLinks)
    .where(
      and(
        eq(shareLinks.tokenHash, hashShareToken(token)),
        isNull(shareLinks.revokedAt),
      ),
    );
  return link ?? null;
}

/** Newest first. */
export async function listSessionsForOwner(
  db: AppDatabase,
  ownerUserId: string,
) {
  return db
    .select()
    .from(sessions)
    .where(eq(sessions.ownerUserId, ownerUserId))
    .orderBy(desc(sessions.startedAt), desc(sessions.id));
}

/**
 * Deletes the session and, by cascade, its laps, stints, pit stops,
 * incidents and share links. Returns false when the caller does not own it.
 * The recording object in storage is not touched here (EVA-25).
 */
export async function deleteSessionForOwner(
  db: AppDatabase,
  ownerUserId: string,
  sessionId: string,
): Promise<boolean> {
  const deleted = await db
    .delete(sessions)
    .where(
      and(eq(sessions.ownerUserId, ownerUserId), eq(sessions.id, sessionId)),
    )
    .returning({ id: sessions.id });
  return deleted.length > 0;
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
    )
    .orderBy(asc(laps.lapNumber));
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
