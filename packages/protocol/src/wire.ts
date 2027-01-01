import * as z from "zod";
import { protocolErrorMessageSchema } from "./error.js";
import {
  incidentEventMessageSchema,
  lapEventMessageSchema,
  pitEventMessageSchema,
} from "./events.js";
import { relayRawFrameMessageSchema } from "./raw-frame.js";
import { sessionInfoMessageSchema } from "./session-info.js";
import { domainSnapshotMessageSchema } from "./snapshot.js";
import { strategyMessageSchema } from "./strategy.js";
import { trackOutlineMessageSchema } from "./track-outline.js";
import {
  inspectProtocolVersion,
  type RejectedVersionDecision,
} from "./version.js";
import { sessionViewersMessageSchema } from "./viewers.js";

export const wireMessageSchema = z.discriminatedUnion("type", [
  relayRawFrameMessageSchema,
  sessionInfoMessageSchema,
  domainSnapshotMessageSchema,
  strategyMessageSchema,
  trackOutlineMessageSchema,
  pitEventMessageSchema,
  incidentEventMessageSchema,
  lapEventMessageSchema,
  sessionViewersMessageSchema,
  protocolErrorMessageSchema,
]);

export type WireMessage = z.infer<typeof wireMessageSchema>;

export type ParseWireMessageResult =
  | { ok: true; message: WireMessage }
  | RejectedVersionDecision
  | {
      ok: false;
      code: "invalid_message";
      message: string;
      /** The fields that failed, such as `payload.FuelLevel`. Never their values. */
      paths?: string[];
    };

const MAX_PATHS = 8;
const MAX_PATH_LENGTH = 60;

/** Stands for a field the schema does not know. Its name is the sender's own text. */
const UNKNOWN_FIELD = "(unknown field)";

/** The failing field names, as the schema has them. */
function failedPaths(issues: readonly z.core.$ZodIssue[]): string[] {
  const paths = new Set<string>();
  for (const issue of issues) {
    if (paths.size >= MAX_PATHS) {
      break;
    }
    const parts =
      issue.code === "unrecognized_keys"
        ? [...issue.path, UNKNOWN_FIELD]
        : issue.path;
    paths.add(parts.map(String).join(".").slice(0, MAX_PATH_LENGTH));
  }
  // A message that is not an object fails at its root, which has no name.
  paths.delete("");
  return [...paths];
}

function readVersion(input: unknown): unknown {
  if (typeof input === "object" && input !== null && "version" in input) {
    return input.version;
  }
  return undefined;
}

/**
 * Accepts the current and previous protocol versions, rejects older ones with
 * an upgrade message, then validates a full snapshot. There is no delta decoding.
 */
export function parseWireMessage(input: unknown): ParseWireMessageResult {
  const decision = inspectProtocolVersion(readVersion(input));
  if (!decision.ok) {
    return decision;
  }

  const parsed = wireMessageSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      code: "invalid_message",
      message: "Message does not match the wire contract.",
      paths: failedPaths(parsed.error.issues),
    };
  }

  return { ok: true, message: parsed.data };
}
