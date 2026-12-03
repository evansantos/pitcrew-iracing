import * as z from "zod";
import { driverHasConsentForName } from "./consent.js";
import { withEnvelope } from "./envelope.js";

const tireSchema = z.strictObject({
  tempCelsius: z.number(),
  wear: z.number().min(0).max(1).describe("0 is new, 1 is worn out."),
});

const opponentSchema = z
  .strictObject({
    carIdx: z.number().int().nonnegative(),
    carNumber: z.string().min(1),
    position: z.number().int().positive(),
    lapDistPct: z.number().min(0).max(1),
    consent: z.boolean(),
    displayName: z.string().min(1).nullable(),
  })
  .refine(driverHasConsentForName, {
    path: ["displayName"],
    message: "displayName is sent only with explicit, revocable consent",
  });

/**
 * Server to dashboard. Full snapshot in SI. Not a delta.
 */
export const domainSnapshotPayloadSchema = z.strictObject({
  sessionTimeSeconds: z.number().nonnegative(),
  lap: z.number().int().nonnegative(),
  lapDistPct: z.number().min(0).max(1),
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
    position: z.number().int().positive(),
    classPosition: z.number().int().positive(),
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
