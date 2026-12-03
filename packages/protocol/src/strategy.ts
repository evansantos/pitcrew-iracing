import * as z from "zod";
import { withEnvelope } from "./envelope.js";

/**
 * Fuel is the first playable recommendation. Tire and pit-window blocks stay
 * null until those engines exist. Values are SI.
 */
export const strategyPayloadSchema = z.strictObject({
  generatedAt: z.iso.datetime(),
  fuel: z.strictObject({
    litersRemaining: z.number().nonnegative(),
    litersPerLap: z
      .number()
      .positive()
      .nullable()
      .describe("Null until the first green lap."),
    litersToAdd: z.number().nonnegative(),
    lapsUntilEmpty: z.number().nonnegative(),
    canFinish: z.boolean(),
  }),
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
