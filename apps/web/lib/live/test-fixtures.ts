import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DomainSnapshotPayload, WireMessage } from "@pitcrew/protocol";

/**
 * Test helpers built on the protocol's canonical fixture, so the web tests
 * fail when the wire contract changes. Not imported by app code.
 */
// A path, not a URL object: under jsdom the global URL is jsdom's, which
// readFileSync does not accept.
const canonical = JSON.parse(
  readFileSync(
    resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../packages/protocol/fixtures/canonical.json",
    ),
    "utf8",
  ),
) as Record<string, WireMessage>;

function fixture<T extends WireMessage["type"]>(
  name: string,
  type: T,
): Extract<WireMessage, { type: T }> {
  const message = canonical[name];
  if (message?.type !== type) {
    throw new Error(`canonical.json has no ${type} under ${name}`);
  }
  return message as Extract<WireMessage, { type: T }>;
}

export const SESSION = "session-1";

/** The fixture restamped as the server sends it: stream "live", new seq, now. */
export function live<T extends WireMessage["type"]>(
  type: T,
  seq: number,
  overrides: { sessionId?: string } = {},
): Extract<WireMessage, { type: T }> {
  const names: Record<string, string> = {
    "session.info": "sessionInfo",
    "domain.snapshot": "domainSnapshot",
    "strategy.recommendation": "strategy",
    "track.outline": "trackOutline",
    "event.pit": "pitEvent",
    "event.incident": "incidentEvent",
    "event.lap": "lapEvent",
    "session.viewers": "sessionViewers",
    "relay.raw_frame": "relayRawFrame",
    error: "error",
  };
  const base = fixture(names[type] ?? type, type);
  return {
    ...structuredClone(base),
    streamId: "live",
    seq,
    sentAt: new Date().toISOString(),
    sessionId: overrides.sessionId ?? SESSION,
  };
}

/** A snapshot message with some player fields changed. */
export function snapshotWith(
  seq: number,
  player: Partial<DomainSnapshotPayload["player"]>,
): Extract<WireMessage, { type: "domain.snapshot" }> {
  const message = live("domain.snapshot", seq);
  return {
    ...message,
    payload: {
      ...message.payload,
      player: { ...message.payload.player, ...player },
    },
  };
}
