import { readFileSync } from "node:fs";
import { TRACK_SURFACE } from "@pitcrew/core";
import {
  type RawSdkFrame,
  type RelayRawFrameMessage,
  type SessionInfoMessage,
  type StrategyMessage,
  strategyMessageSchema,
} from "@pitcrew/protocol";
import { describe, expect, it } from "vitest";
import { MIN_TANK_READ_PCT, StrategyEngine, tankFrom } from "./strategy.js";

const canonical = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/protocol/fixtures/canonical.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { relayRawFrame: RelayRawFrameMessage; sessionInfo: SessionInfoMessage };

const SESSION = "session-1";
const TANK = 100;
const RACE_LAPS = 30;
/** Lap distance per frame. 25 frames a lap, well under the tracker's jump limit. */
const STEP = 0.04;
const DT = 0.1;

function sessionInfo(
  carIdx: number,
  fuelKgPerLiter?: number,
): SessionInfoMessage {
  const base = canonical.sessionInfo;
  return {
    ...base,
    sessionId: SESSION,
    payload: {
      ...base.payload,
      player: {
        ...base.payload.player,
        carIdx,
        ...(fuelKgPerLiter === undefined ? {} : { fuelKgPerLiter }),
      },
    },
  };
}

interface FrameInput {
  i: number;
  progress: number;
  fuel: number;
  /** Player (car 1) on pit road. */
  onPit: boolean;
  extra?: Partial<RawSdkFrame>;
}

/**
 * Two cars. The player is car 1. Car 0 sits on pit road the whole time, so a
 * tracker that read the wrong slot would never see a stint.
 */
function frame({
  i,
  progress,
  fuel,
  onPit,
  extra,
}: FrameInput): RelayRawFrameMessage {
  const base = canonical.relayRawFrame;
  const lap = Math.floor(progress);
  const dist = progress - lap;
  return {
    ...base,
    sessionId: SESSION,
    seq: i,
    payload: {
      ...base.payload,
      SessionTime: 100 + i * DT,
      SessionNum: 2,
      SessionFlags: 0,
      SessionLapsRemainEx: RACE_LAPS - lap,
      Lap: lap,
      LapDistPct: dist,
      FuelLevel: fuel,
      FuelLevelPct: fuel / TANK,
      PlayerCarInPitStall: false,
      CarIdxLapDistPct: [(dist + 0.5) % 1, dist],
      CarIdxPosition: [2, 1],
      CarIdxOnPitRoad: [true, onPit],
      CarIdxLastLapTime: [3, 2.5],
      ...extra,
    },
  };
}

const PIT_IN = 4.6;
const PIT_OUT = 5.3;
const REFUEL_FROM = 4.9;
const REFUEL_TO = 5.0;
const END = 8.5;

/**
 * Laps 1 to 3 at 2 L, a stop on lap 4 to 5 with a fill, then 2.5 L a lap.
 * Calls `onFrame` with the progress and the recommendation for each frame.
 */
function drive(
  engine: StrategyEngine,
  onFrame: (progress: number, message: StrategyMessage | null) => void,
  extra: (progress: number) => Partial<RawSdkFrame> = () => ({}),
): void {
  let fuel = 60;
  for (let i = 0; ; i += 1) {
    const progress = 0.02 + i * STEP;
    if (progress > END) {
      break;
    }
    if (i > 0) {
      const perLap = progress <= PIT_OUT ? 2 : 2.5;
      fuel -= perLap * STEP;
      if (progress > REFUEL_FROM && progress <= REFUEL_TO + 1e-9) {
        fuel += 13;
      }
    }
    const onPit = progress >= PIT_IN && progress < PIT_OUT;
    onFrame(
      progress,
      engine.accept(
        frame({ i, progress, fuel, onPit, extra: extra(progress) }),
      ),
    );
  }
}

function at(
  messages: Map<number, StrategyMessage | null>,
  progress: number,
): StrategyMessage {
  let best: StrategyMessage | null = null;
  let bestKey = Number.POSITIVE_INFINITY;
  for (const [key, message] of messages) {
    if (Math.abs(key - progress) < Math.abs(bestKey - progress)) {
      bestKey = key;
      best = message;
    }
  }
  if (best === null) {
    throw new Error(`no recommendation near ${progress}`);
  }
  return best;
}

function record(
  engine: StrategyEngine,
  extra?: (progress: number) => Partial<RawSdkFrame>,
): Map<number, StrategyMessage | null> {
  const messages = new Map<number, StrategyMessage | null>();
  drive(engine, (progress, message) => messages.set(progress, message), extra);
  return messages;
}

describe("StrategyEngine", () => {
  it("returns nothing for session info", () => {
    expect(new StrategyEngine().accept(sessionInfo(1))).toBeNull();
  });

  it("uses the stint median, resets it at a pit stop seen in CarIdxOnPitRoad, and refills it", () => {
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    const messages = record(engine);

    for (const message of messages.values()) {
      expect(strategyMessageSchema.safeParse(message).success).toBe(true);
    }

    // Before the stop: laps 1 to 3 were green at 2 L.
    const beforePit = at(messages, 4.5).payload.fuel;
    expect(beforePit.status).toBe("estimated");
    expect(beforePit.litersPerLap).toBeCloseTo(2, 6);

    // On pit road the last stint's median still plans the fill.
    const inPit = at(messages, 5.1).payload.fuel;
    expect(inPit.status).toBe("estimated");
    expect(inPit.litersPerLap).toBeCloseTo(2, 6);

    // Out of the pits: a new stint, no green lap yet, so no estimate.
    const outLap = at(messages, 6.5).payload.fuel;
    expect(outLap).toEqual({
      status: "insufficient_data",
      litersRemaining: expect.any(Number),
      litersPerLap: null,
    });

    // Laps 6 and 7 at 2.5 L. The 2 L laps are gone from the median.
    const last = at(messages, END).payload.fuel;
    expect(last.status).toBe("estimated");
    expect(last.litersPerLap).toBeCloseTo(2.5, 6);
    if (last.status === "estimated") {
      // 22 laps left from lap 8 at 2.5 L is about 53.75 L; about 82 L on board.
      expect(last.canFinish).toBe(true);
      expect(last.litersToAdd).toBe(0);
    }

    const tracker = engine.trackerFor(SESSION);
    expect(tracker?.stintCount).toBe(2);
    expect(tracker?.stint).toBe(2);
    expect(tracker?.stintLaps.map((lap) => lap.lap)).toEqual([6, 7]);
  });

  it("reads pit road from the player's slot in session info, not another car's", () => {
    const engine = new StrategyEngine();
    // Car 0 is on pit road the whole time.
    engine.accept(sessionInfo(0));
    const messages = record(engine);
    for (const message of messages.values()) {
      expect(message?.payload.fuel.status).toBe("insufficient_data");
    }
    expect(engine.trackerFor(SESSION)?.stintCount).toBe(0);
  });

  it("plans nothing before session info gives the car index", () => {
    const engine = new StrategyEngine();
    const messages = record(engine);
    for (const message of messages.values()) {
      expect(message?.payload.fuel.status).toBe("insufficient_data");
    }
  });

  it("starts a new tracker when session info names another car", () => {
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    record(engine);
    expect(engine.trackerFor(SESSION)?.stintCount).toBe(2);

    engine.accept(sessionInfo(1));
    expect(engine.trackerFor(SESSION)?.stintCount).toBe(2);

    engine.accept(sessionInfo(0));
    expect(engine.trackerFor(SESSION)?.stintCount).toBe(0);
    expect(engine.trackerFor(SESSION)?.options.playerCarIdx).toBe(0);
  });

  it("drops an off-track lap from the median when PlayerTrackSurface says so", () => {
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    const messages = record(engine, (progress) =>
      progress > 6.4 && progress < 6.6
        ? { PlayerTrackSurface: TRACK_SURFACE.OFF_TRACK }
        : { PlayerTrackSurface: TRACK_SURFACE.ON_TRACK },
    );
    // Only lap 7 is green in this stint: one lap is too few to plan on.
    expect(at(messages, END).payload.fuel.status).toBe("insufficient_data");
    expect(engine.trackerFor(SESSION)?.stintLaps.map((lap) => lap.lap)).toEqual(
      [7],
    );
  });

  it("takes pit road from OnPitRoad when the frame has it", () => {
    const engine = new StrategyEngine();
    // Car 0's slot says pit road all along; OnPitRoad wins.
    engine.accept(sessionInfo(0));
    const messages = record(engine, (progress) => ({
      OnPitRoad: progress >= PIT_IN && progress < PIT_OUT,
    }));
    expect(at(messages, END).payload.fuel.litersPerLap).toBeCloseTo(2.5, 6);
    expect(engine.trackerFor(SESSION)?.stintCount).toBe(2);
  });

  it("adds the kg/h fuel rate in liters only with a valid density", () => {
    const withDensity = new StrategyEngine();
    withDensity.accept(sessionInfo(1, 0.75));
    const rated = record(withDensity, () => ({ FuelUsePerHour: 90 }));
    const fuel = at(rated, END).payload.fuel;
    expect(fuel.fuelUseRate?.kgPerHour).toBe(90);
    expect(fuel.fuelUseRate?.litersPerHour).toBeCloseTo(120, 9);
    // Green laps here take 2.5 s.
    expect(fuel.fuelUseRate?.litersPerLap).toBeCloseTo((120 * 2.5) / 3600, 6);
    expect(strategyMessageSchema.safeParse(at(rated, END)).success).toBe(true);

    const badDensity = new StrategyEngine();
    badDensity.accept(sessionInfo(1, 2));
    const bad = record(badDensity, () => ({ FuelUsePerHour: 90 }));
    expect(at(bad, END).payload.fuel.fuelUseRate).toBeUndefined();

    const noDensity = new StrategyEngine();
    noDensity.accept(sessionInfo(1));
    const none = record(noDensity, () => ({ FuelUsePerHour: 90 }));
    expect(at(none, END).payload.fuel.fuelUseRate).toBeUndefined();

    const noRate = new StrategyEngine();
    noRate.accept(sessionInfo(1, 0.75));
    expect(at(record(noRate), END).payload.fuel.fuelUseRate).toBeUndefined();
  });

  it("numbers messages per session and starts a new stream after release", () => {
    const engine = new StrategyEngine(
      () => new Date("2026-12-27T12:00:00.000Z"),
    );
    engine.accept(sessionInfo(1));
    const first = engine.accept(
      frame({ i: 0, progress: 0.1, fuel: 50, onPit: false }),
    );
    const second = engine.accept(
      frame({ i: 1, progress: 0.14, fuel: 49.9, onPit: false }),
    );
    expect(first?.seq).toBe(0);
    expect(second?.seq).toBe(1);
    expect(second?.streamId).toBe(first?.streamId);
    expect(first?.sentAt).toBe("2026-12-27T12:00:00.000Z");
    expect(first?.payload.generatedAt).toBe("2026-12-27T12:00:00.000Z");
    expect(engine.size).toBe(1);

    engine.release(SESSION);
    expect(engine.size).toBe(0);
    expect(engine.trackerFor(SESSION)).toBeNull();

    const again = engine.accept(
      frame({ i: 2, progress: 0.18, fuel: 49.8, onPit: false }),
    );
    expect(again?.seq).toBe(0);
    expect(again?.streamId).not.toBe(first?.streamId);
  });
});

describe("tankFrom", () => {
  const base = canonical.relayRawFrame.payload;

  it("reads the tank size from fuel level and fraction", () => {
    expect(tankFrom({ ...base, FuelLevel: 41.2, FuelLevelPct: 0.5 })).toBe(
      82.4,
    );
  });

  it("gives null near empty and for an empty tank", () => {
    expect(
      tankFrom({ ...base, FuelLevel: 1, FuelLevelPct: MIN_TANK_READ_PCT / 2 }),
    ).toBeNull();
    expect(tankFrom({ ...base, FuelLevel: 0, FuelLevelPct: 0 })).toBeNull();
  });
});
