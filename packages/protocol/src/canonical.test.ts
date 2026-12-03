import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { protocolJsonSchemas } from "./json-schema.js";
import { relayRawFrameMessageSchema } from "./raw-frame.js";
import { sessionInfoMessageSchema } from "./session-info.js";
import { parseWireMessage, wireMessageSchema } from "./wire.js";

interface CanonicalFixture {
  relayRawFrame: unknown;
  sessionInfo: unknown;
  domainSnapshot: unknown;
  strategy: unknown;
  pitEvent: unknown;
  incidentEvent: unknown;
  lapEvent: unknown;
  error: unknown;
  rejectedOldVersion: unknown;
}

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/canonical.json", import.meta.url), "utf8"),
) as CanonicalFixture;

function jsonSchemaValidator(): Ajv2020 {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat("date-time", true);
  return ajv;
}

const cases = [
  ["relayRawFrame", protocolJsonSchemas.relayRawFrame],
  ["sessionInfo", protocolJsonSchemas.sessionInfo],
  ["domainSnapshot", protocolJsonSchemas.domainSnapshot],
  ["strategy", protocolJsonSchemas.strategy],
  ["pitEvent", protocolJsonSchemas.pitEvent],
  ["incidentEvent", protocolJsonSchemas.incidentEvent],
  ["lapEvent", protocolJsonSchemas.lapEvent],
  ["error", protocolJsonSchemas.error],
] as const;

describe("canonical fixture", () => {
  it("validates every message with Zod and the exported JSON Schema", () => {
    const ajv = jsonSchemaValidator();

    for (const [name, schema] of cases) {
      const message = fixture[name];
      const zod = wireMessageSchema.safeParse(message);
      expect(zod.success, name).toBe(true);

      const validate = ajv.compile(schema);
      expect(
        validate(message),
        `${name} ${JSON.stringify(validate.errors)}`,
      ).toBe(true);
      expect(parseWireMessage(message).ok, name).toBe(true);
    }
  });

  it("keeps raw sentinels: empty-slot lap distance, unclassified position, and a stopped clock", () => {
    const message = structuredClone(fixture.relayRawFrame) as {
      payload: {
        CarIdxLapDistPct: number[];
        CarIdxPosition: number[];
        PlayerCarPosition: number;
        PlayerCarClassPosition: number;
        SessionTimeRemain: number;
      };
    };
    message.payload.CarIdxLapDistPct[0] = -1;
    message.payload.CarIdxPosition[0] = 0;
    message.payload.PlayerCarPosition = 0;
    message.payload.PlayerCarClassPosition = 0;
    message.payload.SessionTimeRemain = -1;
    expect(relayRawFrameMessageSchema.safeParse(message).success).toBe(true);
  });

  it("covers a null and an omitted optional field on the raw frame", () => {
    const message = fixture.relayRawFrame as {
      payload: { OilTemp: null; PlayerCarTowTime?: number };
    };
    expect(message.payload.OilTemp).toBeNull();
    expect(message.payload).not.toHaveProperty("PlayerCarTowTime");
    expect(relayRawFrameMessageSchema.safeParse(message).success).toBe(true);
  });

  it("rejects a name without consent in Zod and JSON Schema", () => {
    const message = structuredClone(fixture.sessionInfo) as {
      payload: {
        drivers: Array<{ consent: boolean; displayName: string | null }>;
      };
    };
    const driver = message.payload.drivers[0];
    if (!driver) {
      throw new Error("fixture is missing a driver");
    }
    driver.consent = false;
    driver.displayName = "Hidden Name";

    expect(sessionInfoMessageSchema.safeParse(message).success).toBe(false);
    const validate = jsonSchemaValidator().compile(
      protocolJsonSchemas.sessionInfo,
    );
    expect(validate(message)).toBe(false);
  });

  it("allows a null liters-per-lap before the first green lap", () => {
    const message = structuredClone(fixture.strategy) as {
      payload: { fuel: { litersPerLap: number | null } };
    };
    message.payload.fuel.litersPerLap = null;
    expect(wireMessageSchema.safeParse(message).success).toBe(true);
  });

  it("rejects an old version in Zod, JSON Schema, and parseWireMessage", () => {
    const ajv = jsonSchemaValidator();
    const validate = ajv.compile(protocolJsonSchemas.relayRawFrame);

    expect(
      wireMessageSchema.safeParse(fixture.rejectedOldVersion).success,
    ).toBe(false);
    expect(validate(fixture.rejectedOldVersion)).toBe(false);
    expect(parseWireMessage(fixture.rejectedOldVersion)).toMatchObject({
      ok: false,
      code: "upgrade_required",
      message: "Protocol version 0 is no longer accepted. Upgrade the relay.",
    });
  });
});
