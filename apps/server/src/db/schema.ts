import {
  boolean,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Internal user. Clerk's subject lives only in `clerk_subject`.
 * Every other table points at `users.id`.
 */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  clerkSubject: text("clerk_subject").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export const relayDevices = pgTable(
  "relay_devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("relay_devices_owner_user_id_idx").on(table.ownerUserId)],
);

/**
 * Recording bytes stay in object storage (EVA-25).
 * `recording_object_key` is the owner-scoped pointer to that object.
 */
export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    relayDeviceId: uuid("relay_device_id").references(() => relayDevices.id, {
      onDelete: "set null",
    }),
    trackName: text("track_name").notNull(),
    carName: text("car_name").notNull(),
    sessionType: text("session_type").notNull(),
    startedAt: timestamp("started_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    recordingObjectKey: text("recording_object_key"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("sessions_owner_user_id_idx").on(table.ownerUserId)],
);

export const laps = pgTable(
  "laps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    lapNumber: integer("lap_number").notNull(),
    lapTimeSeconds: doublePrecision("lap_time_seconds").notNull(),
    fuelUsedLiters: doublePrecision("fuel_used_liters"),
    isValid: boolean("is_valid").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("laps_session_id_lap_number_uidx").on(
      table.sessionId,
      table.lapNumber,
    ),
    index("laps_owner_user_id_idx").on(table.ownerUserId),
  ],
);

export const stints = pgTable(
  "stints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    stintNumber: integer("stint_number").notNull(),
    startedOnLap: integer("started_on_lap").notNull(),
    endedOnLap: integer("ended_on_lap"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("stints_session_id_stint_number_uidx").on(
      table.sessionId,
      table.stintNumber,
    ),
    index("stints_owner_user_id_idx").on(table.ownerUserId),
  ],
);

export const pitStops = pgTable(
  "pit_stops",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    lapNumber: integer("lap_number").notNull(),
    pitInAt: timestamp("pit_in_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    pitOutAt: timestamp("pit_out_at", { withTimezone: true, mode: "date" }),
    fuelAddedLiters: doublePrecision("fuel_added_liters"),
    tiresChanged: boolean("tires_changed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("pit_stops_owner_user_id_idx").on(table.ownerUserId)],
);

export const incidents = pgTable(
  "incidents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    lapNumber: integer("lap_number").notNull(),
    incidentType: text("incident_type").notNull(),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("incidents_owner_user_id_idx").on(table.ownerUserId)],
);

export const shareLinks = pgTable(
  "share_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [index("share_links_owner_user_id_idx").on(table.ownerUserId)],
);
