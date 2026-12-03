import * as z from "zod";
import { withEnvelope } from "./envelope.js";

export const protocolErrorPayloadSchema = z.strictObject({
  code: z.enum(["upgrade_required", "unsupported_version"]),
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
