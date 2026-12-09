import * as z from "zod";
import { withEnvelope } from "./envelope.js";

/**
 * Sent by the server to the session's owner only, whenever spectators join or
 * leave. Spectators never receive it. Viewers are counted, never named.
 */
export const sessionViewersPayloadSchema = z.strictObject({
  spectators: z
    .number()
    .int()
    .nonnegative()
    .describe("Spectators watching through any share link."),
  links: z
    .array(
      z.strictObject({
        shareLinkId: z.string().min(1),
        viewers: z.number().int().nonnegative(),
      }),
    )
    .describe("Spectators per share link that has at least one."),
});

export const sessionViewersMessageSchema = withEnvelope(
  "session.viewers",
  sessionViewersPayloadSchema,
);

export type SessionViewersPayload = z.infer<typeof sessionViewersPayloadSchema>;
export type SessionViewersMessage = z.infer<typeof sessionViewersMessageSchema>;
