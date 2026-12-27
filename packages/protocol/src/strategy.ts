import * as z from "zod";
import { withEnvelope } from "./envelope.js";

const litersRemaining = z.number().nonnegative();

/**
 * `FuelUsePerHour` turned into liters with the car's fuel density. Sent only
 * when the frame has the rate and session info has a valid density. Shown for
 * reference; the plan above never uses it.
 */
const fuelUseRateSchema = z
  .strictObject({
    kgPerHour: z.number().nonnegative(),
    litersPerHour: z.number().nonnegative(),
    litersPerLap: z
      .number()
      .nonnegative()
      .nullable()
      .describe("Null until the player has a green lap time."),
  })
  .optional();

/**
 * Before the first green lap there is no per-lap burn, so the message
 * carries no recommendation. After that, the estimate fields are required.
 */
const fuelSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("insufficient_data"),
    litersRemaining,
    litersPerLap: z.null(),
    fuelUseRate: fuelUseRateSchema,
  }),
  z.strictObject({
    status: z.literal("estimated"),
    litersRemaining,
    litersPerLap: z.number().positive(),
    litersToAdd: z.number().nonnegative(),
    lapsUntilEmpty: z.number().nonnegative(),
    canFinish: z.boolean(),
    fuelUseRate: fuelUseRateSchema,
  }),
]);

/**
 * Fuel is the first playable recommendation. Tire and pit-window blocks stay
 * null until those engines exist. Values are SI.
 */
export const strategyPayloadSchema = z.strictObject({
  generatedAt: z.iso.datetime(),
  fuel: fuelSchema,
  tires: z
    .strictObject({
      changeRecommended: z.boolean(),
      lapsOnTires: z.number().int().nonnegative(),
    })
    .nullable(),
  pitWindow: z
    .strictObject({
      earliestLap: z.number().int().positive(),
      latestLap: z.number().int().positive(),
      status: z.enum(["early", "optimal", "late", "critical"]),
    })
    .nullable(),
});

export const strategyMessageSchema = withEnvelope(
  "strategy.recommendation",
  strategyPayloadSchema,
);

export type StrategyPayload = z.infer<typeof strategyPayloadSchema>;
export type StrategyMessage = z.infer<typeof strategyMessageSchema>;
