import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { protocolJsonSchemas } from "./json-schema.js";
import { domainSnapshotMessageSchema } from "./snapshot.js";

const { domainSnapshot } = JSON.parse(
  readFileSync(new URL("../fixtures/canonical.json", import.meta.url), "utf8"),
) as { domainSnapshot: { payload: Record<string, unknown> } };

describe("domain.snapshot session block", () => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat("date-time", true);
  const validate = ajv.compile(protocolJsonSchemas.domainSnapshot);

  it.each([
    [
      "a clock and a lap count",
      { timeRemainSeconds: 180.5, lapsRemaining: 17 },
    ],
    ["zeros", { timeRemainSeconds: 0, lapsRemaining: 0 }],
    ["nulls", { timeRemainSeconds: null, lapsRemaining: null }],
    // As an older server sends.
    ["no block", undefined],
  ])("accepts %s", (_name, session) => {
    const message = structuredClone(domainSnapshot);
    if (session !== undefined) {
      message.payload.session = session;
    }
    expect(domainSnapshotMessageSchema.safeParse(message).success).toBe(true);
    expect(validate(message)).toBe(true);
  });

  it.each([
    ["the clock's -1", { timeRemainSeconds: -1, lapsRemaining: null }],
    ["a negative lap count", { timeRemainSeconds: null, lapsRemaining: -1 }],
    ["half a block", { timeRemainSeconds: 180 }],
  ])("rejects %s", (_name, session) => {
    const message = structuredClone(domainSnapshot);
    message.payload.session = session;
    expect(domainSnapshotMessageSchema.safeParse(message).success).toBe(false);
    expect(validate(message)).toBe(false);
  });
});
