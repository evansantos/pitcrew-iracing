import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  NOT_LAP_LIMITED,
  nextTireMeasurement,
  opponentsFromSlots,
  sessionLapsRemaining,
} from "./telemetry.js";

function syntheticPayload(name: string): {
  SessionLapsRemainEx: number;
  CarIdxLapDistPct: number[];
  CarIdxPosition: number[];
} {
  const file = JSON.parse(
    readFileSync(
      new URL(`../../protocol/fixtures/synthetic/${name}`, import.meta.url),
      "utf8",
    ),
  ) as {
    message: {
      payload: {
        SessionLapsRemainEx: number;
        CarIdxLapDistPct: number[];
        CarIdxPosition: number[];
      };
    };
  };
  return file.message.payload;
}

describe("opponentsFromSlots", () => {
  it("drops empty slots from the synthetic 64-slot race frame", () => {
    const payload = syntheticPayload("SYNTHETIC-race-lap-limited-64.json");
    const opponents = opponentsFromSlots(
      payload.CarIdxLapDistPct,
      payload.CarIdxPosition,
    );
    expect(payload.CarIdxLapDistPct).toHaveLength(64);
    expect(opponents.length).toBeLessThan(64);
    expect(opponents.some((opponent) => opponent.position === 0)).toBe(false);
    expect(opponents.some((opponent) => opponent.position === null)).toBe(true);
  });

  it("drops empty slots and maps position 0 to null", () => {
    const lapDistPct = Array<number>(64).fill(-1);
    const position = Array<number>(64).fill(0);
    lapDistPct[0] = 0.42;
    position[0] = 4;
    lapDistPct[3] = 0.11;
    position[3] = 0;
    lapDistPct[7] = 0.8;
    position[7] = 1;

    expect(opponentsFromSlots(lapDistPct, position)).toEqual([
      { carIdx: 0, lapDistPct: 0.42, position: 4 },
      { carIdx: 3, lapDistPct: 0.11, position: null },
      { carIdx: 7, lapDistPct: 0.8, position: 1 },
    ]);
  });
});

describe("sessionLapsRemaining", () => {
  it("treats 32767 as not lap-limited", () => {
    const timed = syntheticPayload("SYNTHETIC-timed-session-64.json");
    expect(timed.SessionLapsRemainEx).toBe(NOT_LAP_LIMITED);
    expect(sessionLapsRemaining(timed.SessionLapsRemainEx)).toBeNull();
    expect(sessionLapsRemaining(12)).toBe(12);
    expect(sessionLapsRemaining(32767)).not.toBe(32767);
  });
});

describe("nextTireMeasurement", () => {
  it("never interpolates a stall reading between stops", () => {
    const firstStop = nextTireMeasurement(null, {
      wearRemaining: 1,
      tempCelsius: 70,
      lap: 4,
      inPitStall: true,
    });
    const betweenStops = nextTireMeasurement(firstStop, {
      wearRemaining: 0.5,
      tempCelsius: 95,
      lap: 10,
      inPitStall: false,
    });
    const blendedTowardNextStop = 1 + ((0.8 - 1) * (10 - 4)) / (16 - 4);

    expect(betweenStops.wearRemaining).toBe(1);
    expect(betweenStops.measuredOnLap).toBe(4);
    expect(betweenStops.tempCelsius).toBe(95);
    expect(betweenStops.wearRemaining).not.toBeCloseTo(blendedTowardNextStop);

    expect(
      nextTireMeasurement(betweenStops, {
        wearRemaining: 0.8,
        tempCelsius: 62,
        lap: 16,
        inPitStall: true,
      }),
    ).toEqual({
      wearRemaining: 0.8,
      tempCelsius: 62,
      measuredOnLap: 16,
    });
  });
});
