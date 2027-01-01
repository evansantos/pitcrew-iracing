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
import {
  MIN_TANK_READ_PCT,
  RELEASE_GRACE_MS,
  StrategyEngine,
  type StrategyTimers,
  tankFrom,
} from "./strategy.js";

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
  displayName?: string,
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
        ...(displayName === undefined ? {} : { displayName }),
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

    // Out of the pits: a new stint, no green lap yet, so no estimate. The
    // last stint's 2 L a lap is still known.
    const outLap = at(messages, 6.5).payload.fuel;
    expect(outLap).toEqual({
      status: "insufficient_data",
      litersRemaining: expect.any(Number),
      litersPerLap: null,
      reasons: ["no_fuel_per_lap"],
      known: {
        litersPerLap: expect.closeTo(2, 6),
        lapsUntilEmpty: expect.closeTo(outLap.litersRemaining / 2, 6),
        source: "last_stint",
        // The stop is planned on it, so a car is not left without one.
        canFinish: true,
        reachesFlag: true,
        dryBeforeNextPit: false,
        mayReachPits: true,
        nextStop: null,
      },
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
    const engine = new StrategyEngine({
      now: () => new Date("2026-12-27T12:00:00.000Z"),
    });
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

// iRacing SDK header values, written out so the tests do not lean on core's
// constants: irsdk_checkered is SessionFlags bit 0, IRSDK_UNLIMITED_TIME is
// 604800 s.
const SDK_CHECKERED = 0x0001;
const SDK_UNLIMITED_TIME = 604800;

interface TimedInput {
  i: number;
  sessionTime: number;
  sessionNum: number;
  progress: number;
  fuel: number;
  /** Car 0, the overall leader. */
  leaderProgress: number;
  timeRemain: number;
  flags?: number;
  lapTimes?: [number, number];
}

/** Timed race frame. The player is car 1 and runs second to car 0. */
function timedFrame(input: TimedInput): RelayRawFrameMessage {
  const base = canonical.relayRawFrame;
  const lap = Math.floor(input.progress);
  const dist = input.progress - lap;
  const leaderDist = input.leaderProgress - Math.floor(input.leaderProgress);
  return {
    ...base,
    sessionId: SESSION,
    seq: input.i,
    payload: {
      ...base.payload,
      SessionTime: input.sessionTime,
      SessionNum: input.sessionNum,
      SessionState: 4,
      SessionFlags: input.flags ?? 0,
      SessionLapsRemainEx: 32767,
      SessionTimeRemain: input.timeRemain,
      Lap: lap,
      LapDistPct: dist,
      FuelLevel: input.fuel,
      FuelLevelPct: input.fuel / TANK,
      PlayerCarInPitStall: false,
      CarIdxLapDistPct: [leaderDist, dist],
      CarIdxPosition: [1, 2],
      CarIdxOnPitRoad: [false, false],
      CarIdxLastLapTime: input.lapTimes ?? [2.5, 2.5],
    },
  };
}

describe("StrategyEngine: end of session and session changes", () => {
  it("counts only the current lap once the leader takes the checkered flag (EVA-67)", () => {
    // Both cars on 2.5 s laps (0.04 a frame), 3 L a lap for the player. The
    // leader is a lap up and 0.04 behind on track: it crosses at frame 125.5,
    // just after the player starts its last lap at frame 124.5. The clock
    // hits zero at frame 115, so the leader's crossing is the flag.
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    const flagAt = 126;
    const fuelAt = (progress: number): number => 18.62 - 3 * (progress - 0.02);
    const messages = new Map<number, StrategyMessage | null>();
    for (let i = 0; i <= 151; i += 1) {
      const progress = 0.02 + i * STEP;
      const sessionTime = 100 + i * DT;
      messages.set(
        i,
        engine.accept(
          timedFrame({
            i,
            sessionTime,
            sessionNum: 2,
            progress,
            fuel: fuelAt(progress),
            leaderProgress: progress + 0.96,
            timeRemain: Math.max(0, 111.5 - sessionTime),
            flags: i >= flagAt ? SDK_CHECKERED : 0,
          }),
        ),
      );
    }
    // At the flag: 0.06 into the last lap with 3.5 L. 0.94 of a lap at 3 L
    // is 2.82 L, so it reaches the line. Before the fix the leader's next
    // line was taken as the flag, 2 laps: 5.82 L, 2.32 L to add.
    const atFlag = messages.get(flagAt)?.payload.fuel;
    expect(atFlag?.litersRemaining).toBeCloseTo(3.5, 9);
    expect(atFlag).toMatchObject({
      status: "estimated",
      litersPerLap: expect.closeTo(3, 6),
      litersToAdd: 0,
      canFinish: true,
    });
    // Past the line under the flag: done, nothing to add.
    const done = messages.get(151)?.payload.fuel;
    expect(done).toMatchObject({
      status: "estimated",
      litersToAdd: 0,
      canFinish: true,
    });
    expect(engine.trackerFor(SESSION)?.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
  });

  it("plans the race from race laps only after practice (EVA-66)", () => {
    // Frames 1 s apart. Practice (session 1): 110 s laps at 3 L. Race
    // (session 2): SessionTime starts again, 80 L, 90 s laps at 3 L. The
    // leader (car 0) runs half a lap ahead at the same pace in each.
    const practiceLaps = (engine: StrategyEngine): void => {
      for (let t = 0; t <= 4 * 110; t += 1) {
        const progress = 0.5 + t / 110;
        engine.accept(
          timedFrame({
            i: t,
            sessionTime: t,
            sessionNum: 1,
            progress,
            fuel: 20 - 3 * (t / 110),
            leaderProgress: progress + 0.5,
            timeRemain: 1800 - t,
            lapTimes: [110, 110],
          }),
        );
      }
    };
    const race = (engine: StrategyEngine): StrategyMessage | null => {
      let first: StrategyMessage | null = null;
      for (let t = 0; t <= 3 * 90; t += 1) {
        const progress = 0.95 + t / 90;
        const message = engine.accept(
          timedFrame({
            i: 1000 + t,
            sessionTime: t,
            sessionNum: 2,
            progress,
            fuel: 80 - 3 * (t / 90),
            leaderProgress: progress + 0.5,
            timeRemain: 3785 - t,
            lapTimes: [90, 90],
          }),
        );
        if (first === null && message?.payload.fuel.status === "estimated") {
          first = message;
        }
      }
      return first;
    };

    const afterPractice = new StrategyEngine();
    afterPractice.accept(sessionInfo(1));
    practiceLaps(afterPractice);
    const first = race(afterPractice);

    const raceOnly = new StrategyEngine();
    raceOnly.accept(sessionInfo(1));
    const clean = race(raceOnly);

    // First estimate after two green race laps, 3600 s left. 90 s laps for
    // both cars: about 41 laps at 3 L, 123 L, with about 73.8 L on board.
    // Half a lap of reserve is 1.5 L more.
    expect(clean?.payload.fuel).toMatchObject({
      status: "estimated",
      litersToAdd: expect.closeTo(50.67, 1),
    });
    expect(first?.payload.fuel).toEqual(clean?.payload.fuel);
    const tracker = afterPractice.trackerFor(SESSION);
    expect(tracker?.greenLapTimes.every((t) => Math.abs(t - 90) < 1e-6)).toBe(
      true,
    );
  });

  it("leaves the fuel block insufficient_data in a session with no time limit", () => {
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    const messages = record(engine, () => ({
      SessionLapsRemainEx: 32767,
      SessionTimeRemain: SDK_UNLIMITED_TIME,
    }));
    for (const message of messages.values()) {
      expect(message?.payload.fuel.status).toBe("insufficient_data");
    }
  });

  it("forgets the tank size when session info names another car", () => {
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    record(engine);
    // The new car's frames never give a readable tank size.
    engine.accept(sessionInfo(0));
    const messages = record(engine, (progress) => ({
      OnPitRoad: progress >= PIT_IN && progress < PIT_OUT,
      FuelLevelPct: MIN_TANK_READ_PCT / 2,
    }));
    for (const message of messages.values()) {
      expect(message?.payload.fuel.status).toBe("insufficient_data");
    }
  });
});

describe("StrategyEngine: the numbers on the card", () => {
  interface CardInput {
    perLap: number;
    /** Fuel at progress 1, the start of lap 1. */
    fuelAtOne: number;
    until: number;
    tank?: number;
    extra?: Partial<RawSdkFrame>;
    info?: SessionInfoMessage;
  }

  /** The player leads, no stop, `perLap` liters on every lap. */
  function cardAt(
    { perLap, fuelAtOne, until, tank = TANK, extra, info }: CardInput,
    engine = new StrategyEngine(),
  ) {
    engine.accept(info ?? sessionInfo(1));
    let message: StrategyMessage | null = null;
    const frames = Math.round((until - 0.98) / STEP);
    for (let i = 0; i <= frames; i += 1) {
      const progress = 0.98 + i * STEP;
      const fuel = fuelAtOne - perLap * (progress - 1);
      message = engine.accept(
        frame({
          i,
          progress,
          fuel,
          onPit: false,
          extra: { FuelLevelPct: fuel / tank, ...extra },
        }),
      );
    }
    expect(strategyMessageSchema.safeParse(message).success).toBe(true);
    if (message === null) {
      throw new Error("no recommendation");
    }
    return message.payload.fuel;
  }

  // The frame builder counts RACE_LAPS - lap to go, so at 7.5 it is
  // 30 - 7 = 23 laps with the one in progress, 22.5 laps of distance.

  it("mid-lap, a car that needs a stop", () => {
    // 40 L at 1.0 and 2.5 L a lap: 40 - 6.5 * 2.5 = 23.75 L at 7.5. The
    // flag is 22.5 laps away, 56.25 L, plus 1.25 L for half a lap of
    // reserve: 57.5 - 23.75 = 33.75 L. 23.75 L last 9.5 laps.
    const fuel = cardAt({ perLap: 2.5, fuelAtOne: 40, until: 7.5 });
    expect(fuel).toEqual({
      status: "estimated",
      litersRemaining: expect.closeTo(23.75, 6),
      litersPerLap: expect.closeTo(2.5, 6),
      litersToAdd: expect.closeTo(33.75, 6),
      lapsUntilEmpty: expect.closeTo(9.5, 6),
      canFinish: false,
      reachesFlag: false,
      reserveLiters: expect.closeTo(1.25, 6),
      reserveShortLiters: expect.closeTo(1.25, 6),
      lastLapShortOfReserve: false,
      dryBeforeNextPit: false,
      mayReachPits: true,
      // 23.75 L less the reserve lasts 9 laps, to 16.5, so the last line the
      // car can pit at ends lap 15. There it has 5 L. The flag is 14 laps on:
      // 35 L and the reserve, less those 5 L.
      nextStop: {
        inLap: 15,
        lapsFromNow: 8,
        addLiters: expect.closeTo(33.75, 6),
      },
      assumptions: expect.arrayContaining([
        "reserve_kept",
        "stops_as_late_as_possible",
      ]),
    });
  });

  it("mid-lap, a car that reaches the flag with the reserve", () => {
    // 75 L at 1.0 is 58.75 L at 7.5, 1.25 L over the 57.5 L it takes.
    expect(cardAt({ perLap: 2.5, fuelAtOne: 75, until: 7.5 })).toMatchObject({
      litersToAdd: 0,
      lapsUntilEmpty: expect.closeTo(23.5, 6),
      canFinish: true,
      nextStop: null,
    });
  });

  it.each([
    // At 7.5 the line is half a lap away, and the pit entry a little less.
    [18.75, 1, false, true],
    [17.3, 0.42, true, true],
    [17, 0.3, true, false],
  ])(
    "with %f L at the start of lap 1: %f laps left, short of the line %s, may reach the pits %s",
    (fuelAtOne, laps, short, may) => {
      const fuel = cardAt({ perLap: 2.5, fuelAtOne, until: 7.5 });
      expect(fuel).toMatchObject({
        lapsUntilEmpty: expect.closeTo(laps, 6),
        dryBeforeNextPit: short,
        mayReachPits: may,
        nextStop: { inLap: 7, lapsFromNow: 0 },
      });
    },
  );

  it("plans the stop on the known fuel use when there is no plan", () => {
    // One green lap is known by 2.5, and a plan takes two. 40 L less 1.5 laps
    // of 2.5 L is 36.25 L: less the reserve, 14 laps, to the line at 16.
    expect(cardAt({ perLap: 2.5, fuelAtOne: 40, until: 2.5 })).toMatchObject({
      status: "insufficient_data",
      known: {
        source: "this_stint",
        canFinish: false,
        nextStop: { inLap: 15, lapsFromNow: 13 },
      },
    });
  });

  it("plans no stop at the finish line for a car short on its last lap", () => {
    const last = { SessionLapsRemainEx: 1 };
    // 0.5 laps to go with 1 L, which lasts 0.4.
    const fuel = cardAt({
      perLap: 2.5,
      fuelAtOne: 17.25,
      until: 7.5,
      extra: last,
    });
    expect(fuel).toMatchObject({
      canFinish: false,
      reachesFlag: false,
      dryBeforeNextPit: true,
      nextStop: null,
    });
  });

  it("says when the flag is reached though part of the reserve is missing", () => {
    const flags = (fuelAtOne: number) => {
      const fuel = cardAt({ perLap: 2.5, fuelAtOne, until: 7.5 });
      return fuel.status === "estimated"
        ? [fuel.canFinish, fuel.reachesFlag]
        : null;
    };
    // At 7.5, 16.25 L are gone and the flag takes 56.25 L more: 72.5 L at
    // 1.0. The reserve is 1.25 L on top.
    expect(flags(75)).toEqual([true, true]);
    expect(flags(73.125)).toEqual([false, true]);
    expect(flags(72.4)).toEqual([false, false]);
  });

  it("a car that reaches the flag only on its reserve needs a stop", () => {
    // 73 L at 1.0 is 56.75 L at 7.5: over the 56.25 L to the flag, but
    // 0.75 L short of the reserve.
    expect(cardAt({ perLap: 2.5, fuelAtOne: 73, until: 7.5 })).toMatchObject({
      litersToAdd: expect.closeTo(0.75, 6),
      canFinish: false,
    });
    // 0.05 L short of it is not worth a stop, and none is asked for.
    expect(cardAt({ perLap: 2.5, fuelAtOne: 73.7, until: 7.5 })).toMatchObject({
      litersToAdd: 0,
      reserveShortLiters: expect.closeTo(0.05, 6),
      canFinish: true,
    });
  });

  it("says when the tank runs dry before the next chance to pit", () => {
    // 17 L at 1.0 is 0.75 L at 7.5: 0.3 lap of fuel, 0.5 lap to the line.
    expect(cardAt({ perLap: 2.5, fuelAtOne: 17, until: 7.5 })).toMatchObject({
      lapsUntilEmpty: expect.closeTo(0.3, 6),
      canFinish: false,
      dryBeforeNextPit: true,
    });
  });

  it("still plans with a tank of barely more than a lap", () => {
    // 3 L tank, 2.5 L a lap. Only 0.5 L is left for a reserve.
    expect(
      cardAt({
        perLap: 2.5,
        fuelAtOne: 17.5,
        until: 7.5,
        tank: 3,
        extra: { FuelLevelPct: 1.25 / 3 },
      }),
    ).toMatchObject({
      status: "estimated",
      reserveLiters: expect.closeTo(0.5, 6),
    });
  });

  it("gives the fuel use and the reason when the race distance is unknown", () => {
    const open = {
      SessionLapsRemainEx: 32767,
      SessionTimeRemain: SDK_UNLIMITED_TIME,
    };
    expect(
      cardAt({ perLap: 2.5, fuelAtOne: 40, until: 7.5, extra: open }),
    ).toEqual({
      status: "insufficient_data",
      litersRemaining: expect.closeTo(23.75, 6),
      litersPerLap: null,
      reasons: ["unlimited_time"],
      known: {
        litersPerLap: expect.closeTo(2.5, 6),
        lapsUntilEmpty: expect.closeTo(9.5, 6),
        source: "this_stint",
      },
    });
    // On the first lap nothing is known yet.
    expect(
      cardAt({ perLap: 2.5, fuelAtOne: 40, until: 1.5, extra: open }),
    ).toMatchObject({
      reasons: ["unlimited_time", "no_fuel_per_lap"],
      known: null,
    });
    // One green lap, and no readable tank size.
    expect(
      cardAt({
        perLap: 2.5,
        fuelAtOne: 40,
        until: 2.5,
        extra: { FuelLevelPct: 0 },
      }),
    ).toMatchObject({ reasons: ["no_tank_size"] });
    expect(cardAt({ perLap: 2.5, fuelAtOne: 40, until: 2.5 })).toMatchObject({
      reasons: ["too_few_sample_laps"],
    });
  });

  it("adds the lap a follower still owes, and says so", () => {
    // Car 0 leads by 0.2 lap. At 7.9 it is at 8.1, so the count is
    // 30 - 8 = 22, while the player has 23 laps with the one in progress:
    // 22.1 laps, 55.25 L, plus 1.25 L. 40 - 6.9 * 2.5 = 22.75 L on board.
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    let fuel: StrategyMessage["payload"]["fuel"] | undefined;
    for (let i = 0; i <= 173; i += 1) {
      const progress = 0.98 + i * STEP;
      const liters = 40 - 2.5 * (progress - 1);
      fuel = engine.accept(
        frame({
          i,
          progress,
          fuel: liters,
          onPit: false,
          extra: {
            SessionLapsRemainEx: RACE_LAPS - Math.floor(progress + 0.2),
            CarIdxLapDistPct: [(progress + 0.2) % 1, progress % 1],
            CarIdxPosition: [1, 2],
          },
        }),
      )?.payload.fuel;
    }
    expect(fuel).toMatchObject({
      litersRemaining: expect.closeTo(22.75, 6),
      litersToAdd: expect.closeTo(33.75, 6),
      assumptions: expect.arrayContaining([
        "player_still_on_leaders_last_lap",
        "player_laps_follow_leader_finish",
      ]),
    });
  });

  it("says a lap race's count rests on the car ahead, except for the leader", () => {
    const inPlace = (positions: number[]) =>
      cardAt({
        perLap: 2.5,
        fuelAtOne: 40,
        until: 7.5,
        extra: { CarIdxPosition: positions },
      });
    const follows = expect.arrayContaining([
      "player_laps_follow_leader_finish",
    ]);
    expect(inPlace([1, 2])).toMatchObject({ assumptions: follows });
    expect(inPlace([2, 1])).toMatchObject({
      assumptions: expect.not.arrayContaining([
        "player_laps_follow_leader_finish",
      ]),
    });
  });

  describe("the leader's crossing by session type", () => {
    /**
     * Car 0 is position 1 and 0.4 lap ahead on the road; the sim counts
     * `count` laps. Liters to add with the player at 7.5 (car 0 at 7.9)
     * and at 7.7 (car 0 at 8.1).
     */
    function toAdd(info: SessionInfoMessage | null, sessionNum = 2) {
      const engine = new StrategyEngine();
      engine.accept(sessionInfo(1));
      const seen: number[] = [];
      for (let i = 0; i <= 168; i += 1) {
        const progress = 0.98 + i * STEP;
        if (i === 100 && info !== null) {
          engine.accept(info);
        }
        const fuel = engine.accept(
          frame({
            i,
            progress,
            fuel: 40 - 2.5 * (progress - 1),
            onPit: false,
            extra: {
              SessionNum: sessionNum,
              SessionLapsRemainEx: RACE_LAPS - Math.floor(progress),
              CarIdxLapDistPct: [(progress + 0.4) % 1, progress % 1],
              CarIdxPosition: [1, 2],
            },
          }),
        )?.payload.fuel;
        if ((i === 163 || i === 168) && fuel?.status === "estimated") {
          seen.push(fuel.litersToAdd);
        }
      }
      return seen;
    }
    const typed = (type: SessionInfoMessage["payload"]["session"]["type"]) => {
      const info = sessionInfo(1);
      return {
        ...info,
        payload: {
          ...info.payload,
          session: { ...info.payload.session, type },
        },
      };
    };
    // The count is 30 - 7 = 23, so the flag takes 23 laps of 2.5 L from the
    // start of lap 7, where 40 - 15 = 25 L are on board, plus 1.25 L:
    // 57.5 + 1.25 - 25 = 33.75 L, and an owed lap is 2.5 L more.
    const same = [33.75, 33.75].map((liters) => expect.closeTo(liters, 6));
    const owed = [33.75, 36.25].map((liters) => expect.closeTo(liters, 6));

    it.each(["practice", "qualify", "warmup", "testing"] as const)(
      "adds no lap in %s, where position 1 is the best lap",
      (type) => {
        expect(toAdd(typed(type))).toEqual(same);
      },
    );

    it.each(["race", "unknown"] as const)("adds it in %s", (type) => {
      expect(toAdd(typed(type))).toEqual(owed);
    });

    it("adds it when session info is still about another session", () => {
      expect(toAdd(typed("practice"), 3)).toEqual(owed);
    });
  });

  describe("after session info", () => {
    const onTrack = (
      track: Partial<SessionInfoMessage["payload"]["track"]>,
    ): SessionInfoMessage => {
      const info = sessionInfo(1);
      return {
        ...info,
        payload: {
          ...info.payload,
          track: { ...info.payload.track, ...track },
        },
      };
    };
    const warm = (engine: StrategyEngine): void => {
      cardAt(
        {
          perLap: 2.5,
          fuelAtOne: 40,
          until: 7.5,
          info: onTrack({ id: 10, configName: "GP" }),
        },
        engine,
      );
    };

    it("forgets the laps of another track or layout", () => {
      for (const track of [
        { id: 11, configName: "GP" },
        { id: 10, configName: "National" },
      ]) {
        const engine = new StrategyEngine();
        warm(engine);
        expect(engine.trackerFor(SESSION)?.stintLaps).toHaveLength(6);
        expect(engine.rivalsFor(SESSION)?.cars).toHaveLength(2);
        engine.accept(onTrack(track));
        expect(engine.trackerFor(SESSION)?.stintLaps).toEqual([]);
        expect(engine.trackerFor(SESSION)?.options.playerCarIdx).toBe(1);
        expect(engine.rivalsFor(SESSION)?.cars).toEqual([]);
        // The tank size went too: this frame has no readable one.
        const next = engine.accept(
          frame({
            i: 0,
            progress: 0.1,
            fuel: 30,
            onPit: false,
            extra: { FuelLevelPct: 0 },
          }),
        );
        expect(next?.payload.fuel).toMatchObject({
          reasons: ["no_fuel_per_lap", "no_tank_size"],
          known: null,
        });
      }
    });

    it("keeps them for the same track, and when the layout goes blank", () => {
      const engine = new StrategyEngine();
      warm(engine);
      for (const configName of ["GP", "", "GP"]) {
        engine.accept(onTrack({ id: 10, configName }));
        expect(engine.trackerFor(SESSION)?.stintLaps).toHaveLength(6);
      }
    });
  });
});

describe("StrategyEngine: a frame of the same sim tick", () => {
  const paused = (extra: Partial<RawSdkFrame> = {}) =>
    frame({ i: 5, progress: 1.2, fuel: 40, onPit: false, extra });

  it("gives no new recommendation, but still reads caution", () => {
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    expect(engine.accept(paused())?.seq).toBe(0);
    expect(engine.accept(paused())).toBeNull();
    // irsdk_caution, 0x4000, on the repeat still marks the lap.
    expect(engine.accept(paused({ SessionFlags: 0x4000 }))).toBeNull();
    expect(engine.trackerFor(SESSION)?.lap.reasons).toContain("caution");
    // The sim moves on.
    const next = engine.accept(
      frame({ i: 6, progress: 1.24, fuel: 39.9, onPit: false }),
    );
    expect(next?.seq).toBe(1);
    // A new tick at the same time, or the same tick at a new time, is news.
    const { SessionTick, SessionTime } = paused().payload;
    expect(
      engine.accept(paused({ SessionTick: SessionTick + 1 })),
    ).not.toBeNull();
    expect(
      engine.accept(
        paused({
          SessionTick: SessionTick + 1,
          SessionTime: SessionTime + 0.1,
        }),
      ),
    ).not.toBeNull();
  });

  it("answers again after session info changed, not after a repeat of it", () => {
    const engine = new StrategyEngine();
    engine.accept(sessionInfo(1));
    engine.accept(paused());
    engine.accept(sessionInfo(1));
    expect(engine.accept(paused())).toBeNull();
    engine.accept(sessionInfo(1, 0.75));
    expect(engine.accept(paused())).not.toBeNull();
    expect(engine.accept(paused())).toBeNull();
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

/** Timers that only fire when a test says so. */
class ManualTimers implements StrategyTimers {
  private next = 0;
  readonly pending = new Map<number, { callback: () => void; ms: number }>();
  set(callback: () => void, ms: number): number {
    this.next += 1;
    this.pending.set(this.next, { callback, ms });
    return this.next;
  }
  clear(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  runAll(): void {
    const due = [...this.pending.values()];
    this.pending.clear();
    for (const { callback } of due) {
      callback();
    }
  }
}

describe("StrategyEngine: reconnect grace (EVA-72)", () => {
  function setup(connected: () => boolean = () => false) {
    const timers = new ManualTimers();
    const engine = new StrategyEngine({
      timers,
      isConnected: connected,
    });
    engine.accept(sessionInfo(1));
    const recommendations = record(engine);
    const before = at(recommendations, END);
    return { timers, engine, before };
  }

  it("keeps the tracker and its plan when the relay comes back within the grace", () => {
    const { timers, engine, before } = setup();
    expect(before.payload.fuel.status).toBe("estimated");
    const tracker = engine.trackerFor(SESSION);
    engine.releaseLater(SESSION);
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([
      RELEASE_GRACE_MS,
    ]);
    expect(RELEASE_GRACE_MS).toBe(60_000);
    // The reconnected relay's next frame cancels the release.
    const next = engine.accept(
      frame({ i: 500, progress: END + STEP, fuel: 30, onPit: false }),
    );
    expect(timers.pending.size).toBe(0);
    timers.runAll();
    expect(engine.size).toBe(1);
    expect(engine.trackerFor(SESSION)?.stintCount).toBe(tracker?.stintCount);
    expect(next?.streamId).toBe(before.streamId);
    expect(next?.seq).toBe(before.seq + 1);
    // The fuel median survived, so the plan is still there.
    expect(next?.payload.fuel.status).toBe("estimated");
    expect(next?.payload.fuel.litersPerLap).toBeCloseTo(2.5, 6);
  });

  it("releases the tracker once the grace passes with no relay", () => {
    const { timers, engine } = setup();
    engine.releaseLater(SESSION);
    expect(engine.size).toBe(1);
    timers.runAll();
    expect(engine.size).toBe(0);
    expect(engine.trackerFor(SESSION)).toBeNull();
  });

  it("does not release a session that still has a live connection", () => {
    let connected = true;
    const { timers, engine } = setup(() => connected);
    // Another connection is open as this one closes: nothing is scheduled.
    engine.releaseLater(SESSION);
    expect(timers.pending.size).toBe(0);
    // A connection opened during the grace keeps it at the end too.
    connected = false;
    engine.releaseLater(SESSION);
    connected = true;
    timers.runAll();
    expect(engine.size).toBe(1);
  });

  it("starts the grace over on a second close, with one timer", () => {
    const { timers, engine } = setup();
    engine.releaseLater(SESSION);
    engine.releaseLater(SESSION);
    expect(timers.pending.size).toBe(1);
  });

  it("a deleted session is released at once and its grace cancelled", () => {
    const { timers, engine } = setup();
    engine.releaseLater(SESSION);
    engine.release(SESSION);
    expect(engine.size).toBe(0);
    expect(timers.pending.size).toBe(0);
  });

  it("a stale timer never releases a newer tracker for the same id", () => {
    const { timers, engine } = setup();
    engine.releaseLater(SESSION);
    const stale = [...timers.pending.values()][0];
    engine.release(SESSION);
    engine.accept(frame({ i: 0, progress: 0.1, fuel: 50, onPit: false }));
    stale?.callback();
    expect(engine.size).toBe(1);
  });

  it("does nothing for an unknown session, and nothing after close", () => {
    const { timers, engine } = setup();
    engine.releaseLater("other-session");
    expect(timers.pending.size).toBe(0);
    engine.releaseLater(SESSION);
    engine.close();
    expect(timers.pending.size).toBe(0);
    engine.releaseLater(SESSION);
    expect(timers.pending.size).toBe(0);
    expect(engine.size).toBe(1);
  });

  it("uses real timers by default", async () => {
    const engine = new StrategyEngine({ releaseGraceMs: 5 });
    engine.accept(frame({ i: 0, progress: 0.1, fuel: 50, onPit: false }));
    engine.releaseLater(SESSION);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(engine.size).toBe(0);
  });

  it("starts a new stint when tyre wear jumps across a reconnect gap (EVA-82)", () => {
    const { engine } = setup();
    expect(engine.trackerFor(SESSION)?.stint).toBe(2);
    engine.releaseLater(SESSION);
    // Wear is frozen on track at the fixture's stall reading (~0.96). After
    // a stop hidden in the gap the stall reads 0.80.
    const next = engine.accept(
      frame({
        i: 500,
        progress: END + STEP,
        fuel: 29.8,
        onPit: false,
        extra: {
          LFwearL: 0.8,
          LFwearM: 0.8,
          LFwearR: 0.8,
          RFwearL: 0.8,
          RFwearM: 0.8,
          RFwearR: 0.8,
          LRwearL: 0.8,
          LRwearM: 0.8,
          LRwearR: 0.8,
          RRwearL: 0.8,
          RRwearM: 0.8,
          RRwearR: 0.8,
        },
      }),
    );
    expect(engine.trackerFor(SESSION)?.stint).toBe(3);
    expect(engine.trackerFor(SESSION)?.stintLaps).toEqual([]);
    expect(next?.payload.fuel.status).toBe("insufficient_data");
  });

  it("starts a new stint when session info names another driver (EVA-82)", () => {
    const { engine } = setup();
    expect(engine.trackerFor(SESSION)?.stintLaps.length).toBeGreaterThan(0);
    engine.accept(sessionInfo(1, undefined, "Relief Driver"));
    expect(engine.trackerFor(SESSION)?.stint).toBe(3);
    expect(engine.trackerFor(SESSION)?.stintLaps).toEqual([]);
    expect(engine.trackerFor(SESSION)?.options.playerCarIdx).toBe(1);
  });
});

describe("StrategyEngine rivals (EVA-19)", () => {
  /**
   * Player is car 2 (GT3). Session info lists the other drivers out of
   * CarIdx order, so a lookup by drivers-list index would mix them up.
   * Car 0 (#12) gave no consent; car 1 (#3) did; car 3 (#40) is GT4.
   */
  function rivalInfo(
    player: Partial<SessionInfoMessage["payload"]["player"]> = {},
    drivers?: SessionInfoMessage["payload"]["drivers"],
  ): SessionInfoMessage {
    const base = canonical.sessionInfo;
    return {
      ...base,
      sessionId: SESSION,
      payload: {
        ...base.payload,
        player: {
          ...base.payload.player,
          carIdx: 2,
          carClass: "GT3",
          ...player,
        },
        drivers: drivers ?? [
          {
            carIdx: 3,
            carNumber: "40",
            carClass: "GT4",
            carScreenName: "Test GT4",
            consent: false,
            displayName: null,
          },
          {
            carIdx: 1,
            carNumber: "3",
            carClass: "GT3",
            carScreenName: "Test GT3",
            consent: true,
            displayName: "Consented Driver",
          },
          {
            carIdx: 0,
            carNumber: "12",
            carClass: "GT3",
            carScreenName: "Test GT3",
            consent: false,
            displayName: null,
          },
        ],
      },
    };
  }

  /** Four cars, all lapping in 10 s; car 1 leads, then 0, the player, 3. */
  function rivalFrame(i: number, extra: Partial<RawSdkFrame> = {}) {
    const base = canonical.relayRawFrame;
    const t = i * 0.25;
    const at = (start: number) => (start + t / 10) % 1;
    return {
      ...base,
      sessionId: SESSION,
      seq: i,
      payload: {
        ...base.payload,
        SessionTime: 100 + t,
        SessionNum: 2,
        SessionFlags: 0,
        CarIdxLapDistPct: [at(0.5), at(0.6), at(0.4), at(0.1)],
        CarIdxPosition: [2, 1, 3, 4],
        CarIdxOnPitRoad: [false, false, false, false],
        CarIdxLastLapTime: [10, 10, 10, 10],
        ...extra,
      },
    } satisfies RelayRawFrameMessage;
  }

  function lastRivals(engine: StrategyEngine, frames = 120) {
    let message: StrategyMessage | null = null;
    for (let i = 0; i < frames; i += 1) {
      message = engine.accept(rivalFrame(i));
    }
    expect(strategyMessageSchema.safeParse(message).success).toBe(true);
    return message?.payload.rivals;
  }

  it("says no_session_info before session info arrives", () => {
    const engine = new StrategyEngine();
    expect(engine.accept(rivalFrame(0))?.payload.rivals).toEqual({
      status: "insufficient_data",
      reason: "no_session_info",
    });
  });

  it("sends rivals keyed by CarIdx, labelled by car number, named only with consent", () => {
    const engine = new StrategyEngine();
    engine.accept(rivalInfo());
    const rivals = lastRivals(engine);
    if (rivals?.status !== "ok") {
      throw new Error("expected a rivals block");
    }
    expect(rivals.playerClass).toBe("GT3");
    expect(rivals.player).toMatchObject({ carIdx: 2, classPosition: 3 });
    expect(rivals.rivals.map((r) => r.carIdx)).toEqual([1, 0, 3]);
    const [leader, ahead, gt4] = rivals.rivals;
    expect(leader).toMatchObject({
      carIdx: 1,
      carNumber: "3",
      label: "#3",
      carClass: "GT3",
      classPosition: 1,
      consent: true,
      displayName: "Consented Driver",
    });
    expect(ahead).toMatchObject({
      carIdx: 0,
      carNumber: "12",
      label: "#12",
      classPosition: 2,
      consent: false,
      displayName: null,
    });
    expect(gt4).toMatchObject({
      carIdx: 3,
      label: "#40",
      carClass: "GT4",
      classPosition: 1,
      consent: false,
      displayName: null,
    });
    // 0.1 lap at 10 s a lap: one second, from the server.
    expect(ahead?.gapToPlayerS).toBeCloseTo(1, 6);
    expect(rivals.player?.intervalToCarAheadS).toBeCloseTo(1, 6);
    expect(JSON.stringify(rivals)).not.toMatch(/member/i);
    // The undercut looks at car 0, directly ahead in class, not the leader.
    expect(rivals.undercut).toMatchObject({ targetCarIdx: 0 });
  });

  it("says player_class_unknown whenever session info has no player class", () => {
    const gt4 = (carIdx: number, carNumber: string, carClass = "GT4") => ({
      carIdx,
      carNumber,
      carClass,
      carScreenName: "Test GT4",
      consent: false as const,
      displayName: null,
    });
    const unknown = {
      status: "insufficient_data",
      reason: "player_class_unknown",
    };
    const cases: [string, SessionInfoMessage][] = [
      // Every other driver shares the player's car model and class.
      [
        "all other drivers share one class",
        rivalInfo(
          { carIdx: 0, carClass: undefined },
          canonical.sessionInfo.payload.drivers,
        ),
      ],
      // Parker's case: the player (car 2) is the only GT3 and every other
      // driver is GT4. `drivers` holds only the other cars.
      [
        "the player is alone in their class",
        rivalInfo({ carClass: undefined }, [
          gt4(0, "12"),
          gt4(1, "3"),
          gt4(3, "40"),
        ]),
      ],
      // MCP's case: the player is the only GT4 Amateur, and every other car
      // of the same model is GT4 Pro.
      [
        "same car model, other class only",
        rivalInfo({ carClass: undefined, carScreenName: "Test GT4" }, [
          gt4(0, "12", "GT4 Pro"),
          gt4(1, "3", "GT4 Pro"),
        ]),
      ],
    ];
    for (const [name, info] of cases) {
      const engine = new StrategyEngine();
      engine.accept(info);
      expect(lastRivals(engine, 4), name).toEqual(unknown);
    }

    // With the class sent, it is used as is.
    const sent = new StrategyEngine();
    sent.accept(
      rivalInfo({ carClass: "GT4 Amateur", carScreenName: "Test GT4" }, [
        gt4(0, "12", "GT4 Pro"),
        gt4(1, "3", "GT4 Amateur"),
      ]),
    );
    expect(lastRivals(sent, 4)).toMatchObject({
      status: "ok",
      playerClass: "GT4 Amateur",
    });
  });

  describe("when a slot in session info changes", () => {
    const base = rivalInfo().payload.drivers;
    /** Session info with car 0's entry changed. */
    const withCar0 = (change: Partial<(typeof base)[number]>) =>
      rivalInfo(
        {},
        base.map((driver) =>
          driver.carIdx === 0
            ? ({ ...driver, ...change } as typeof driver)
            : driver,
        ),
      );
    /** Cars 0 and 1 each stop for 2 s; then the infos arrive. */
    const stopsAfter = (...infos: SessionInfoMessage[]) => {
      const engine = new StrategyEngine();
      engine.accept(rivalInfo());
      for (let i = 0; i < 120; i += 1) {
        const pit = i >= 70 && i < 78;
        engine.accept(
          rivalFrame(i, { CarIdxOnPitRoad: [pit, pit, false, false] }),
        );
      }
      for (const info of infos) {
        engine.accept(info);
      }
      const rivals = engine.accept(rivalFrame(120))?.payload.rivals;
      if (rivals?.status !== "ok") {
        throw new Error("expected a rivals block");
      }
      return [0, 1].map((carIdx) => {
        const row = rivals.rivals.find((r) => r.carIdx === carIdx);
        return [row?.pit.stops, row?.recentPaceS === null];
      });
    };
    const kept = [1, false];
    const dropped = [0, true];

    it.each([
      ["number", { carNumber: "777" }],
      ["class", { carClass: "GT4" }],
      ["car", { carScreenName: "Other GT3" }],
    ])("drops that slot's history on another %s", (_name, change) => {
      expect(stopsAfter(withCar0(change))).toEqual([dropped, kept]);
    });

    it("keeps it through a driver swap, a repeat and a blank", () => {
      const swapped = withCar0({ consent: true, displayName: "Second Driver" });
      expect(stopsAfter(swapped)).toEqual([kept, kept]);
      expect(stopsAfter(rivalInfo())).toEqual([kept, kept]);
      expect(stopsAfter(withCar0({ carNumber: "" }))).toEqual([kept, kept]);
    });

    it("tells the next car after a blank entry for the one before", () => {
      const blank = withCar0({
        carNumber: "",
        carClass: " ",
        carScreenName: "",
      });
      const next = withCar0({ carNumber: "777" });
      expect(stopsAfter(blank, next)).toEqual([dropped, kept]);
      expect(stopsAfter(blank, blank, next)).toEqual([dropped, kept]);
      expect(stopsAfter(blank, withCar0({ carClass: "GT4" }))).toEqual([
        dropped,
        kept,
      ]);
      expect(stopsAfter(blank, rivalInfo())).toEqual([kept, kept]);
    });

    it("remembers nothing of the car before for a blank in the next one's entry", () => {
      // #777 comes without a car name, stops once, then its name arrives.
      const engine = new StrategyEngine();
      engine.accept(rivalInfo());
      engine.accept(rivalFrame(0));
      engine.accept(withCar0({ carNumber: "777", carScreenName: "" }));
      for (let i = 1; i < 120; i += 1) {
        const pit = i >= 70 && i < 78;
        engine.accept(
          rivalFrame(i, { CarIdxOnPitRoad: [pit, false, false, false] }),
        );
      }
      engine.accept(withCar0({ carNumber: "777", carScreenName: "Other GT3" }));
      const rivals = engine.accept(rivalFrame(120))?.payload.rivals;
      expect(
        rivals?.status === "ok" &&
          rivals.rivals.find((r) => r.carIdx === 0)?.pit.stops,
      ).toBe(1);
    });

    it("tells the next car in a slot that was empty for a while", () => {
      const without = rivalInfo(
        {},
        base.filter((driver) => driver.carIdx !== 0),
      );
      expect(stopsAfter(without, rivalInfo())).toEqual([kept, kept]);
      expect(stopsAfter(without, withCar0({ carNumber: "777" }))).toEqual([
        dropped,
        kept,
      ]);
    });
  });

  it("ranks a class by the SDK position and makes no pit call in practice", () => {
    const engine = new StrategyEngine();
    const info = rivalInfo();
    engine.accept({
      ...info,
      payload: {
        ...info.payload,
        session: { ...info.payload.session, type: "practice" },
      },
    });
    // By best lap: car 0, the player, car 1. On the road car 1 is first.
    const rivals = engine.accept(
      rivalFrame(0, { CarIdxPosition: [1, 3, 2, 4] }),
    )?.payload.rivals;
    expect(rivals).toMatchObject({
      player: { classPosition: 2 },
      rivals: [
        { carIdx: 0, classPosition: 1 },
        { carIdx: 1, classPosition: 3 },
        { carIdx: 3, classPosition: 1 },
      ],
      undercut: { status: "insufficient_data", reason: "not_racing" },
      overcut: { status: "insufficient_data", reason: "not_racing" },
    });
  });

  it("uses no roster of another session, whichever comes first", () => {
    const engine = new StrategyEngine();
    const infoFor = (num: number, displayName: string) => {
      const info = rivalInfo();
      return {
        ...info,
        payload: {
          ...info.payload,
          session: { ...info.payload.session, num },
          drivers: info.payload.drivers.map((driver) =>
            driver.carIdx === 1 && driver.consent
              ? { ...driver, displayName }
              : driver,
          ),
        },
      };
    };
    const rivalsAt = (i: number, SessionNum: number) =>
      engine.accept(rivalFrame(i, { SessionNum }))?.payload.rivals;
    const none = { status: "insufficient_data", reason: "no_session_info" };

    engine.accept(infoFor(2, "Before"));
    expect(JSON.stringify(rivalsAt(0, 2))).toContain("Before");
    // The next session's frames come before its info.
    expect(rivalsAt(1, 3)).toEqual(none);
    engine.accept(infoFor(3, "After"));
    const now = JSON.stringify(rivalsAt(2, 3));
    expect(now).toContain("After");
    expect(now).not.toContain("Before");
    // And the other way round.
    engine.accept(infoFor(4, "Later"));
    expect(rivalsAt(3, 3)).toEqual(none);
    expect(JSON.stringify(rivalsAt(4, 4))).toContain("Later");
  });

  it("makes no pit call while the race's length or the session's type is unknown", () => {
    const undercutIn = (
      type: "race" | "unknown",
      extra: Partial<RawSdkFrame> = {},
    ) => {
      const engine = new StrategyEngine();
      const info = rivalInfo();
      engine.accept({
        ...info,
        payload: {
          ...info.payload,
          session: { ...info.payload.session, type },
        },
      });
      lastRivals(engine);
      const rivals = engine.accept(rivalFrame(120, extra))?.payload.rivals;
      return rivals?.status === "ok" ? rivals.undercut : null;
    };
    const withheld = (reason: string) => ({
      status: "insufficient_data",
      reason,
      targetCarIdx: 0,
    });
    expect(undercutIn("unknown")).toEqual(withheld("session_type_unknown"));
    // The clock has not started, so nobody knows how many laps are to come.
    expect(
      undercutIn("race", { SessionLapsRemainEx: 32767, SessionTimeRemain: -1 }),
    ).toEqual(withheld("distance_unknown"));
    expect(undercutIn("race")).not.toMatchObject({
      reason: expect.stringMatching(/unknown/),
    });
  });

  it("makes no pit call with too few laps left", () => {
    const engine = new StrategyEngine();
    engine.accept(rivalInfo());
    lastRivals(engine);
    const undercutWith = (i: number, SessionLapsRemainEx: number) => {
      const rivals = engine.accept(rivalFrame(i, { SessionLapsRemainEx }))
        ?.payload.rivals;
      return rivals?.status === "ok" ? rivals.undercut : null;
    };
    expect(undercutWith(120, 2)).toEqual({
      status: "insufficient_data",
      reason: "too_few_laps_left",
      targetCarIdx: 0,
    });
    expect(undercutWith(121, 3)).not.toMatchObject({
      reason: "too_few_laps_left",
    });
  });

  describe("with a blank class", () => {
    const drivers = rivalInfo().payload.drivers;
    const classes = (car3: string, car1: string, car0: string) =>
      drivers.map((driver, i) => ({
        ...driver,
        carClass: [car3, car1, car0][i] ?? "",
      }));

    it.each([
      ["some rivals have one", classes("GT4", "", "")],
      ["nobody has one", classes("", " ", "")],
    ])("does not guess the player's when %s", (_name, cars) => {
      for (const carClass of ["", "  "]) {
        const engine = new StrategyEngine();
        engine.accept(rivalInfo({ carClass }, cars));
        expect(lastRivals(engine, 4)).toEqual({
          status: "insufficient_data",
          reason: "player_class_unknown",
        });
      }
    });

    it("races only cars known to be in the player's class", () => {
      const engine = new StrategyEngine();
      // Car 0 is directly ahead on the road, but its class is blank.
      engine.accept(rivalInfo({}, classes("GT4", "GT3", "")));
      const rivals = lastRivals(engine);
      if (rivals?.status !== "ok") {
        throw new Error("expected a rivals block");
      }
      expect(rivals.player).toMatchObject({ carIdx: 2, classPosition: 2 });
      expect(rivals.undercut).toMatchObject({ targetCarIdx: 1 });
      expect(rivals.overcut).toMatchObject({ targetCarIdx: 1 });
      expect(rivals.rivals.find((r) => r.carIdx === 0)).toMatchObject({
        carClass: "-",
      });
    });
  });

  it("starts the rival state over when the player's car changes", () => {
    const engine = new StrategyEngine();
    engine.accept(rivalInfo());
    lastRivals(engine, 40);
    expect(engine.rivalsFor(SESSION)?.cars.length).toBe(4);
    engine.accept(rivalInfo({ carIdx: 1 }));
    expect(engine.rivalsFor(SESSION)?.cars).toEqual([]);
  });
});
