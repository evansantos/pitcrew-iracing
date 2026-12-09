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
  | { ok: false; code: "invalid_message"; message: string };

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
    };
  }

  return { ok: true, message: parsed.data };
}
