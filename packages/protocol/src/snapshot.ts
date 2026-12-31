import * as z from "zod";
import { withDriverConsent } from "./consent.js";
import { withEnvelope } from "./envelope.js";

const tireSchema = z.strictObject({
  tempCelsius: z.number(),
  wearRemaining: z
    .number()
    .min(0)
    .max(1)
    .describe("Tread remaining. 1 is new."),
  measuredOnLap: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe(
      "Lap of the last pit-stall wear reading. Null when the car has not been measured in the stall yet.",
    ),
});

const classifiedPosition = z
  .number()
  .int()
  .positive()
  .nullable()
  .describe("Null when the raw position is 0 (not classified).");

const opponentSchema = withDriverConsent({
  carIdx: z.number().int().nonnegative(),
  carNumber: z.string().min(1),
  position: classifiedPosition,
  lapDistPct: z.number().min(0).max(1),
});

/** The flags a driver acts on. Others the sim shows are left out. */
export const SESSION_FLAGS = [
  "red",
  "yellow",
  "caution",
  "oneLapToGreen",
  "green",
  "blue",
  "white",
  "checkered",
  "black",
  "disqualified",
  "repair",
] as const;

export type SessionFlag = (typeof SESSION_FLAGS)[number];

/**
 * Server to dashboard. Full snapshot in SI. Not a delta.
 */
export const domainSnapshotPayloadSchema = z.strictObject({
  sessionTimeSeconds: z.number().nonnegative(),
  lap: z.number().int().nonnegative(),
  lapDistPct: z.number().min(0).max(1),
  session: z
    .strictObject({
      timeRemainSeconds: z
        .number()
        .nonnegative()
        .nullable()
        .describe(
          "SessionTimeRemain. Null before the clock starts and without a time limit.",
        ),
      lapsRemaining: z
        .number()
        .int()
        .nonnegative()
        .nullable()
        .describe(
          "SessionLapsRemainEx as the sim counts it. Null when the session is not lap-limited.",
        ),
    })
    .optional()
    .describe("What the sim says is left of the session."),
  flags: z
    .array(z.enum(SESSION_FLAGS))
    .optional()
    .describe("The flags out now, from SessionFlags."),
  onPitRoad: z
    .boolean()
    .optional()
    .describe("The player's car is on pit road or in its stall."),
  player: z.strictObject({
    speedMps: z.number().nonnegative(),
    rpm: z.number().nonnegative(),
    gear: z.number().int(),
    throttle: z.number().min(0).max(1),
    brake: z.number().min(0).max(1),
    fuelLiters: z.number().nonnegative(),
    fuelPct: z.number().min(0).max(1),
    lastLapSeconds: z.number().positive().nullable(),
    bestLapSeconds: z.number().positive().nullable(),
    position: classifiedPosition,
    classPosition: classifiedPosition,
    incidentCount: z.number().int().nonnegative(),
    displayName: z.string().min(1),
  }),
  track: z.strictObject({
    tempCelsius: z.number(),
    airTempCelsius: z.number(),
  }),
  tires: z.strictObject({
    lf: tireSchema,
    rf: tireSchema,
    lr: tireSchema,
    rr: tireSchema,
  }),
  opponents: z.array(opponentSchema).max(64),
  damage: z
    .strictObject({
      lf: z.number().min(0).max(1),
      rf: z.number().min(0).max(1),
      lr: z.number().min(0).max(1),
      rr: z.number().min(0).max(1),
    })
    .nullable()
    .describe(
      "Null when the car does not report corner damage. 0 is none, 1 is destroyed.",
    ),
});

export const domainSnapshotMessageSchema = withEnvelope(
  "domain.snapshot",
  domainSnapshotPayloadSchema,
);

export type DomainSnapshotPayload = z.infer<typeof domainSnapshotPayloadSchema>;
export type DomainSnapshotMessage = z.infer<typeof domainSnapshotMessageSchema>;
