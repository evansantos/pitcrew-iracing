import * as z from "zod";
import { withDriverConsent } from "./consent.js";
import { withEnvelope } from "./envelope.js";

/**
 * Refusing a blank would refuse the whole message, and without session info
 * nothing is recorded.
 */
const blank = "As in the session YAML. Empty when iRacing leaves it blank.";

const otherDriverSchema = withDriverConsent({
  carIdx: z.number().int().nonnegative(),
  carNumber: z.string().describe(blank),
  carClass: z.string().describe(blank),
  carScreenName: z.string().describe(blank),
});

/**
 * Subset of iRacing's session YAML. Other drivers' names are already
 * anonymized here, because recordings store the wire bytes unchanged.
 * The racer's own name may be present. Member ids are dropped.
 */
export const sessionInfoPayloadSchema = z.strictObject({
  track: z.strictObject({
    name: z.string().min(1),
    configName: z
      .string()
      .describe(`${blank} Some tracks have a single, unnamed layout.`),
    id: z.number().int(),
    lengthMeters: z.number().positive(),
  }),
  session: z.strictObject({
    num: z.number().int().nonnegative(),
    type: z.enum([
      "practice",
      "qualify",
      "race",
      "warmup",
      "testing",
      "unknown",
    ]),
    name: z.string().min(1),
    laps: z
      .number()
      .int()
      .positive()
      .nullable()
      .describe("Null when the session is timed, not lap-limited."),
    timeSeconds: z
      .number()
      .positive()
      .nullable()
      .describe("Null when the session is lap-limited, not timed."),
  }),
  player: z.strictObject({
    carIdx: z.number().int().nonnegative(),
    carNumber: z.string().describe(blank),
    carScreenName: z.string().min(1),
    displayName: z.string().min(1).describe("The racer's own name."),
    carClass: z
      .string()
      .optional()
      .describe(
        "The player's car class, as in drivers[].carClass, blank included. Optional until the relay sends it; without it the rivals block says player_class_unknown.",
      ),
    fuelKgPerLiter: z
      .number()
      .positive()
      .optional()
      .describe(
        "DriverInfo.DriverCarFuelKgPerLtr: fuel density, kg per liter. Optional until the relay sends it.",
      ),
  }),
  drivers: z.array(otherDriverSchema).max(64),
});

export const sessionInfoMessageSchema = withEnvelope(
  "session.info",
  sessionInfoPayloadSchema,
);

export type SessionInfoPayload = z.infer<typeof sessionInfoPayloadSchema>;
export type SessionInfoMessage = z.infer<typeof sessionInfoMessageSchema>;
