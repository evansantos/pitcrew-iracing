import * as z from "zod";
import { withEnvelope } from "./envelope.js";

/** East and north of start/finish, in meters. */
export const trackOutlinePointsSchema = z
  .array(z.tuple([z.number(), z.number()]))
  .min(50)
  .max(2000)
  .describe(
    "East and north of the first point, in meters. Evenly spaced by lap distance from start/finish, so point i is at i / length of a lap. The last joins the first.",
  );

/**
 * Server to dashboard. The shape of the track, rebuilt from a clean lap this
 * driver drove. Sent once it is known, and again to a viewer who connects.
 * Null points take back the last outline: the car may be on another layout.
 */
export const trackOutlinePayloadSchema = z.strictObject({
  trackId: z.number().int().describe("track.id in session.info."),
  configName: z
    .string()
    .describe(
      "track.configName in session.info. Empty while iRacing gives none, and then the outline is good for this visit only.",
    ),
  lengthMeters: z.number().positive().describe("track.lengthMeters."),
  points: trackOutlinePointsSchema.nullable(),
});

export const trackOutlineMessageSchema = withEnvelope(
  "track.outline",
  trackOutlinePayloadSchema,
);

export type TrackOutlinePayload = z.infer<typeof trackOutlinePayloadSchema>;
export type TrackOutlineMessage = z.infer<typeof trackOutlineMessageSchema>;
