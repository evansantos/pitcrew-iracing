import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { protocolJsonSchemas } from "./json-schema.js";
import { relayRawFrameMessageSchema } from "./raw-frame.js";
import { sessionInfoMessageSchema } from "./session-info.js";
import { strategyMessageSchema } from "./strategy.js";

/** EVA-62: optional tracker inputs on the raw frame and session info. */
const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/canonical.json", import.meta.url), "utf8"),
) as {
  relayRawFrame: { payload: Record<string, unknown> };
  sessionInfo: { payload: { player: Record<string, unknown> } };
  strategy: { payload: { fuel: Record<string, unknown> } };
};

function validator(schema: object) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat("date-time", true);
  return ajv.compile(schema);
}

function frameWith(fields: Record<string, unknown>) {
  const message = structuredClone(fixture.relayRawFrame);
  Object.assign(message.payload, fields);
  return message;
}

function checkFrame(message: unknown): [boolean, boolean] {
  return [
    relayRawFrameMessageSchema.safeParse(message).success,
    validator(protocolJsonSchemas.relayRawFrame)(message) as boolean,
  ];
}

describe("raw frame tracker fields", () => {
  it("accepts a frame without them", () => {
    const message = structuredClone(fixture.relayRawFrame);
    for (const key of ["PlayerTrackSurface", "OnPitRoad", "FuelUsePerHour"]) {
      expect(message.payload).not.toHaveProperty(key);
    }
    expect(checkFrame(message)).toEqual([true, true]);
  });

  it("accepts the heading and velocity the track map needs", () => {
    const motion = { YawNorth: -3.1, VelocityX: 62.1, VelocityY: -0.4 };
    expect(checkFrame(frameWith(motion))).toEqual([true, true]);
    for (const key of Object.keys(motion)) {
      expect(checkFrame(frameWith({ [key]: null }))).toEqual([false, false]);
    }
  });

  it("accepts a frame with them", () => {
    const message = frameWith({
      PlayerTrackSurface: 3,
      OnPitRoad: false,
      FuelUsePerHour: 52.4,
    });
    expect(checkFrame(message)).toEqual([true, true]);
    expect(checkFrame(frameWith({ PlayerTrackSurface: -1 }))).toEqual([
      true,
      true,
    ]);
  });

  it.each([
    ["PlayerTrackSurface", "3"],
    ["PlayerTrackSurface", 1.5],
    ["OnPitRoad", 1],
    ["OnPitRoad", "true"],
    ["FuelUsePerHour", "52"],
    ["FuelUsePerHour", -1],
    ["FuelUsePerHour", null],
  ])("rejects %s = %j", (key, value) => {
    expect(checkFrame(frameWith({ [key]: value }))).toEqual([false, false]);
  });
});

describe("session info fuel density", () => {
  function infoWith(density: unknown) {
    const message = structuredClone(fixture.sessionInfo);
    if (density !== undefined) {
      message.payload.player.fuelKgPerLiter = density;
    }
    return message;
  }

  function check(message: unknown): [boolean, boolean] {
    return [
      sessionInfoMessageSchema.safeParse(message).success,
      validator(protocolJsonSchemas.sessionInfo)(message) as boolean,
    ];
  }

  it("is optional", () => {
    expect(check(infoWith(undefined))).toEqual([true, true]);
    expect(check(infoWith(0.75))).toEqual([true, true]);
  });

  it.each([["0.75"], [0], [-0.75], [null]])("rejects %j", (density) => {
    expect(check(infoWith(density))).toEqual([false, false]);
  });
});

describe("strategy fuel use rate", () => {
  function strategyWith(fuel: Record<string, unknown>) {
    const message = structuredClone(fixture.strategy);
    message.payload.fuel = fuel;
    return message;
  }

  function check(message: unknown): [boolean, boolean] {
    return [
      strategyMessageSchema.safeParse(message).success,
      validator(protocolJsonSchemas.strategy)(message) as boolean,
    ];
  }

  const rate = { kgPerHour: 90, litersPerHour: 120, litersPerLap: 3.2 };

  it("is optional on both fuel blocks", () => {
    const estimated = fixture.strategy.payload.fuel;
    expect(check(strategyWith(estimated))).toEqual([true, true]);
    expect(check(strategyWith({ ...estimated, fuelUseRate: rate }))).toEqual([
      true,
      true,
    ]);
    const insufficient = {
      status: "insufficient_data",
      litersRemaining: 41.2,
      litersPerLap: null,
    };
    expect(check(strategyWith(insufficient))).toEqual([true, true]);
    expect(
      check(
        strategyWith({
          ...insufficient,
          fuelUseRate: { ...rate, litersPerLap: null },
        }),
      ),
    ).toEqual([true, true]);
  });

  it.each([
    [{ ...rate, kgPerHour: "90" }],
    [{ ...rate, litersPerHour: -1 }],
    [{ kgPerHour: 90, litersPerHour: 120 }],
    [{ ...rate, densityKgPerLiter: 0.75 }],
    [null],
  ])("rejects %j", (fuelUseRate) => {
    const estimated = fixture.strategy.payload.fuel;
    expect(check(strategyWith({ ...estimated, fuelUseRate }))).toEqual([
      false,
      false,
    ]);
  });
});
