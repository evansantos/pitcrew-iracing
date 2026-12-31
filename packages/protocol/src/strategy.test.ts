import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { protocolJsonSchemas } from "./json-schema.js";
import { strategyMessageSchema } from "./strategy.js";

const canonical = JSON.parse(
  readFileSync(new URL("../fixtures/canonical.json", import.meta.url), "utf8"),
) as { strategy: { payload: { fuel: Record<string, unknown> } } };

const firstLap = JSON.parse(
  readFileSync(
    new URL("../fixtures/first-lap-strategy.json", import.meta.url),
    "utf8",
  ),
) as {
  payload: {
    fuel: {
      status: string;
      litersRemaining: number;
      litersPerLap: number | null;
      litersToAdd?: number;
      lapsUntilEmpty?: number;
      canFinish?: boolean;
    };
  };
};

function validator() {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat("date-time", true);
  return ajv.compile(protocolJsonSchemas.strategy);
}

describe("first-lap fuel contract", () => {
  it("validates the insufficient-data fixture with Zod and JSON Schema", () => {
    expect(strategyMessageSchema.safeParse(firstLap).success).toBe(true);
    expect(validator()(firstLap)).toBe(true);
  });

  it("rejects recommendation fields on an insufficient-data fuel block", () => {
    const message = structuredClone(firstLap);
    message.payload.fuel.litersToAdd = 8;
    message.payload.fuel.lapsUntilEmpty = 17;
    message.payload.fuel.canFinish = false;

    expect(strategyMessageSchema.safeParse(message).success).toBe(false);
    expect(validator()(message)).toBe(false);
  });

  it("rejects an estimate that omits the recommendation fields", () => {
    const message = structuredClone(firstLap);
    message.payload.fuel = {
      status: "estimated",
      litersRemaining: 41.2,
      litersPerLap: 2.4,
    };

    expect(strategyMessageSchema.safeParse(message).success).toBe(false);
    expect(validator()(message)).toBe(false);
  });
});

describe("estimated fuel contract", () => {
  it("takes reachesFlag as an optional boolean", () => {
    // Without it, as an older server sends.
    expect(strategyMessageSchema.safeParse(canonical.strategy).success).toBe(
      true,
    );
    for (const [reachesFlag, valid] of [
      [true, true],
      [false, true],
      [null, false],
    ] as const) {
      const message = structuredClone(canonical.strategy);
      message.payload.fuel.reachesFlag = reachesFlag;
      expect(strategyMessageSchema.safeParse(message).success).toBe(valid);
      expect(validator()(message)).toBe(valid);
    }
  });
});
