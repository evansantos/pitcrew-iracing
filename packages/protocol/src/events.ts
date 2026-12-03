import * as z from "zod";
import { withEnvelope } from "./envelope.js";

const carNumberSchema = z.string().min(1);

export const pitEventPayloadSchema = z.strictObject({
  carNumber: carNumberSchema,
  lap: z.number().int().positive(),
  sessionTimeSeconds: z.number().nonnegative(),
  durationSeconds: z.number().nonnegative().nullable(),
});

export const incidentEventPayloadSchema = z.strictObject({
  carNumber: carNumberSchema
    .nullable()
    .describe("Null when the car cannot be identified."),
  lap: z.number().int().nonnegative(),
  sessionTimeSeconds: z.number().nonnegative(),
  incidentPoints: z.number().int().nonnegative().nullable(),
});

export const lapEventPayloadSchema = z.strictObject({
  carNumber: carNumberSchema,
  lap: z.number().int().positive(),
  lapTimeSeconds: z.number().positive(),
  sessionTimeSeconds: z.number().nonnegative(),
});

export const pitEventMessageSchema = withEnvelope(
  "event.pit",
  pitEventPayloadSchema,
);
export const incidentEventMessageSchema = withEnvelope(
  "event.incident",
  incidentEventPayloadSchema,
);
export const lapEventMessageSchema = withEnvelope(
  "event.lap",
  lapEventPayloadSchema,
);

export type PitEventMessage = z.infer<typeof pitEventMessageSchema>;
export type IncidentEventMessage = z.infer<typeof incidentEventMessageSchema>;
export type LapEventMessage = z.infer<typeof lapEventMessageSchema>;
