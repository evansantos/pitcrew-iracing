import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Mirrors `APP_LOCALES` and `UNIT_SYSTEMS` in @pitcrew/core. drizzle-kit loads
 * this file through CommonJS and cannot import that ESM-only package, so the
 * lists are repeated here and a test keeps them equal.
 */
export const USER_LOCALES = ["en", "pt-BR"] as const;
export const USER_UNIT_SYSTEMS = ["metric", "imperial"] as const;

/**
 * Internal user. Clerk's subject lives only in `clerk_subject`.
 * Every other table points at `users.id`.
 *
 * `locale` and `units` are the signed-in preferences (EVA-48). Null means the
 * user has not chosen yet, so the web app keeps using its cookie and copies
 * it here on first sign-in.
 */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clerkSubject: text("clerk_subject").notNull().unique(),
    locale: text("locale").$type<(typeof USER_LOCALES)[number]>(),
    units: text("units").$type<(typeof USER_UNIT_SYSTEMS)[number]>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "users_locale_known",
      sql`${table.locale} in (${inList(USER_LOCALES)})`,
    ),
    check(
      "users_units_known",
      sql`${table.units} in (${inList(USER_UNIT_SYSTEMS)})`,
    ),
  ],
);

/** Our own constant lists only, so quoting them inline is safe. */
function inList(values: readonly string[]) {
  return sql.raw(values.map((value) => `'${value}'`).join(", "));
}

export const relayDevices = pgTable(
  "relay_devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    /**
     * SHA-256 of the relay's long-lived token (EVA-12). Null for a device
     * that was never paired, which therefore cannot authenticate.
     */
    tokenHash: text("token_hash").unique(),
    lastUsedAt: timestamp("last_used_at", {
      withTimezone: true,
      mode: "date",
    }),
    /** Set when the owner revokes the device. Its token stops working. */
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "relay_devices_label_length",
      sql`char_length(${table.label}) between 1 and 64`,
    ),
    unique("relay_devices_id_owner_user_id_key").on(
      table.id,
      table.ownerUserId,
    ),
    index("relay_devices_owner_user_id_idx").on(table.ownerUserId),
  ],
);

/**
 * A one-time code the web app shows so a relay can pair (EVA-12). Only the
 * SHA-256 of the code is stored. A code works once, before `expires_at`.
 */
export const relayPairingCodes = pgTable(
  "relay_pairing_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("relay_pairing_codes_owner_user_id_idx").on(table.ownerUserId),
  ],
);

/**
 * Recording bytes stay in object storage (EVA-25).
 * `recording_object_key` is the owner-scoped pointer to that object.
 *
 * `relay_device_id` is a composite foreign key to
 * `relay_devices (id, owner_user_id)`. Migration 0000 uses Postgres 16
 * `ON DELETE SET NULL (relay_device_id)` so deleting a device clears the
 * pointer and leaves `owner_user_id` in place. Drizzle's `onDelete: "set null"`
 * is the closest the schema model can say.
 */
export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    relayDeviceId: uuid("relay_device_id"),
    trackName: text("track_name").notNull(),
    carName: text("car_name").notNull(),
    sessionType: text("session_type").notNull(),
    startedAt: timestamp("started_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    recordingObjectKey: text("recording_object_key"),
    /** track id, session number, and type from session.info. Not the socket. */
    iracingSessionKey: text("iracing_session_key"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("sessions_id_owner_user_id_key").on(table.id, table.ownerUserId),
    foreignKey({
      name: "sessions_relay_device_owner_fk",
      columns: [table.relayDeviceId, table.ownerUserId],
      foreignColumns: [relayDevices.id, relayDevices.ownerUserId],
    }).onDelete("set null"),
    index("sessions_owner_user_id_idx").on(table.ownerUserId),
    uniqueIndex("sessions_owner_iracing_key_uidx")
      .on(table.ownerUserId, table.iracingSessionKey)
      .where(sql`${table.endedAt} is null`),
  ],
);

export const laps = pgTable(
  "laps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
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
    foreignKey({
      name: "laps_session_owner_fk",
      columns: [table.sessionId, table.ownerUserId],
      foreignColumns: [sessions.id, sessions.ownerUserId],
    }).onDelete("cascade"),
    index("laps_owner_user_id_idx").on(table.ownerUserId),
    check("laps_lap_number_nonnegative", sql`${table.lapNumber} >= 0`),
    check("laps_lap_time_seconds_positive", sql`${table.lapTimeSeconds} > 0`),
    check(
      "laps_fuel_used_liters_nonnegative",
      sql`${table.fuelUsedLiters} >= 0`,
    ),
  ],
);

export const stints = pgTable(
  "stints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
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
    foreignKey({
      name: "stints_session_owner_fk",
      columns: [table.sessionId, table.ownerUserId],
      foreignColumns: [sessions.id, sessions.ownerUserId],
    }).onDelete("cascade"),
    index("stints_owner_user_id_idx").on(table.ownerUserId),
    check(
      "stints_ended_on_lap_after_start",
      sql`${table.endedOnLap} >= ${table.startedOnLap}`,
    ),
  ],
);

export const pitStops = pgTable(
  "pit_stops",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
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
  (table) => [
    foreignKey({
      name: "pit_stops_session_owner_fk",
      columns: [table.sessionId, table.ownerUserId],
      foreignColumns: [sessions.id, sessions.ownerUserId],
    }).onDelete("cascade"),
    index("pit_stops_owner_user_id_idx").on(table.ownerUserId),
    check("pit_stops_lap_number_nonnegative", sql`${table.lapNumber} >= 0`),
    check(
      "pit_stops_fuel_added_liters_nonnegative",
      sql`${table.fuelAddedLiters} >= 0`,
    ),
  ],
);

export const incidents = pgTable(
  "incidents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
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
  (table) => [
    foreignKey({
      name: "incidents_session_owner_fk",
      columns: [table.sessionId, table.ownerUserId],
      foreignColumns: [sessions.id, sessions.ownerUserId],
    }).onDelete("cascade"),
    index("incidents_owner_user_id_idx").on(table.ownerUserId),
    check("incidents_lap_number_nonnegative", sql`${table.lapNumber} >= 0`),
  ],
);

export const shareLinks = pgTable(
  "share_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    maxViewers: integer("max_viewers").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    check(
      "share_links_max_viewers_range",
      sql`${table.maxViewers} between 1 and 25`,
    ),
    foreignKey({
      name: "share_links_session_owner_fk",
      columns: [table.sessionId, table.ownerUserId],
      foreignColumns: [sessions.id, sessions.ownerUserId],
    }).onDelete("cascade"),
    index("share_links_owner_user_id_idx").on(table.ownerUserId),
  ],
);

/**
 * A track's shape, rebuilt from a clean lap this owner drove. One per track
 * and layout. `version` is `TRACK_OUTLINE_VERSION` in core: an outline from
 * another version is not used, and the next clean lap replaces it.
 */
export const trackOutlines = pgTable(
  "track_outlines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    trackId: integer("track_id").notNull(),
    /** Empty when iRacing leaves the layout's name blank. */
    configName: text("config_name").notNull(),
    lengthMeters: doublePrecision("length_meters").notNull(),
    version: integer("version").notNull(),
    points: jsonb("points").$type<[number, number][]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("track_outlines_owner_track_config_uidx").on(
      table.ownerUserId,
      table.trackId,
      table.configName,
    ),
    check(
      "track_outlines_length_meters_positive",
      sql`${table.lengthMeters} > 0`,
    ),
  ],
);
