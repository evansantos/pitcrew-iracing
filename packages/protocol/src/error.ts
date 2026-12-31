import * as z from "zod";
import { withEnvelope } from "./envelope.js";

export const protocolErrorPayloadSchema = z.strictObject({
  code: z.enum([
    "upgrade_required",
    "unsupported_version",
    /** One of the relay's messages was refused. The socket stays open. */
    "message_rejected",
  ]),
  reason: z
    .string()
    .min(1)
    .optional()
    .describe("Set with message_rejected: why, such as rate_limited."),
  detail: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Set with message_rejected: the fields that failed. Never their values.",
    ),
  message: z.string().min(1),
  rejectedVersion: z.number().int().nullable(),
  currentVersion: z.number().int().positive(),
  acceptedVersions: z.array(z.number().int().positive()).min(1),
});

export const protocolErrorMessageSchema = withEnvelope(
  "error",
  protocolErrorPayloadSchema,
);

export type ProtocolErrorMessage = z.infer<typeof protocolErrorMessageSchema>;
