import * as z from "zod";
import { CURRENT_PROTOCOL_VERSION } from "./version.js";

export const sentAtSchema = z.iso.datetime();

export function withEnvelope<
  const TypeName extends string,
  Payload extends z.ZodType,
>(type: TypeName, payload: Payload) {
  return z.strictObject({
    version: z.literal(CURRENT_PROTOCOL_VERSION),
    type: z.literal(type),
    streamId: z.string().min(1).describe("Identity of one ordered stream."),
    sessionId: z
      .string()
      .min(1)
      .describe("PitCrew session this message belongs to."),
    seq: z
      .number()
      .int()
      .nonnegative()
      .describe("Monotonic sequence for streamId, starting at 0."),
    sentAt: sentAtSchema.describe(
      "UTC timestamp when the sender created the message.",
    ),
    payload,
  });
}
