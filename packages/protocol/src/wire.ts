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

/** The failing field names. An unknown field is named by its own key. */
function failedPaths(issues: readonly z.core.$ZodIssue[]): string[] {
  const paths = new Set<string>();
  for (const issue of issues) {
    const keys = issue.code === "unrecognized_keys" ? issue.keys : [null];
    for (const key of keys) {
      if (paths.size >= MAX_PATHS) {
        return [...paths];
      }
      const parts = key === null ? issue.path : [...issue.path, key];
      paths.add(parts.map(String).join(".").slice(0, MAX_PATH_LENGTH));
    }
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
