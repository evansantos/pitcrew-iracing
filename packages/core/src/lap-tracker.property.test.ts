/**
 * Property-based tests for the lap tracker (EVA-101).
 *
 * CI uses a fixed seed and a modest run count so the suite stays fast and
 * reproducible. Locally:
 *
 *   FC_SEED=7 FC_NUM_RUNS=400 pnpm --filter @pitcrew/core test src/lap-tracker.property.test.ts
 *
 * Known open bugs are excluded from the passing properties. Each pin first
 * checks setup in a passing test, then asserts the specific broken state
 * observed on this head and names the desired state:
 *   EVA-98 late-finish hold misses P1 inherited after the flag returns
 *   EVA-99 dt 0 clock reset. Local yellow is pinned as current behavior;
 *   whether only a full-course caution should count is still EVA-63.
 *   EVA-100 dropped-frame gaps in lap analysis
 *
 * `raceArb` keeps the player on the lead lap. Pit and tow are chaos-only
 * and feed the no-throw property, because those stops can put the player
 * a lap behind the leader while RemainEx still follows the leader.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { planFuel } from "./fuel-strategy.js";
import { type LapSample, splitLaps } from "./lap-analysis.js";
import {
  initialTrackerState,
  type LapsLeft,
  lapsLeft,
  playerLapTimeS,
  SESSION_STATE,
  stepTracker,
  stintFuelPerLap,
  type TrackerFrame,
} from "./lap-tracker.js";
import {
  chaosRaceArb,
  eva98RaceArb,
  type GeneratedRace,
  GREEN_FLAGS,
  generateRace,
  independentLeaderFinishS,
  independentPlayerLapsToFlag,
  independentTimedLapsRemaining,
  PLAYER_CAR_IDX,
  raceArb,
} from "./lap-tracker.race-gen.js";

const CI_SEED = 101101;
const CI_RUNS = 48;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const seed = envInt("FC_SEED", CI_SEED);
const numRuns = envInt("FC_NUM_RUNS", CI_RUNS);

function fcParams(): fc.Parameters<unknown> {
  return { seed, numRuns, verbose: false };
}

function isFiniteNumber(value: number): boolean {
  return Number.isFinite(value);
}

function assertFiniteNonNegative(value: number, label: string): void {
  expect(isFiniteNumber(value), label).toBe(true);
  expect(value, label).toBeGreaterThanOrEqual(0);
}

function walkRace(race: GeneratedRace): {
  left: LapsLeft[];
  finished: boolean[];
} {
  let state = initialTrackerState({ playerCarIdx: race.playerCarIdx });
  const left: LapsLeft[] = [];
  const finished: boolean[] = [];
  for (const frame of race.frames) {
    const step = stepTracker(state, frame);
    state = step.state;
    const result = lapsLeft(state, frame);
    left.push(result);
    finished.push(state.checkered?.finished === true);
    if (result.status === "ok") {
      assertFiniteNonNegative(result.lapsRemaining, "lapsRemaining");
      if (result.kind === "checkered") {
        expect(typeof result.finished).toBe("boolean");
      }
      if (result.kind === "timed") {
        assertFiniteNonNegative(result.secondsRemaining, "secondsRemaining");
        assertFiniteNonNegative(result.leaderFinishInS, "leaderFinishInS");
        expect(result.leaderLapTimeS).toBeGreaterThan(0);
        expect(result.playerLapTimeS).toBeGreaterThan(0);
      }
      const sample = stintFuelPerLap(state);
      const lapTime = playerLapTimeS(state);
      const plan = planFuel({
        currentLap: frame.Lap,
        player: {
          lapTimeS: lapTime ?? race.playerLapS,
          lapFraction: frame.LapDistPct >= 1 ? 0 : frame.LapDistPct,
        },
        fuelLiters: Math.min(frame.FuelLevel, 100),
        tankLiters: 100,
        fuelPerLap: sample ?? {
          liters: 2.4,
          laps: 3,
          lastSampleLap: frame.Lap,
        },
        distance: result.distance,
      });
      if (plan.status === "ok") {
        assertFiniteNonNegative(plan.lapsRemaining, "plan.lapsRemaining");
        assertFiniteNonNegative(plan.distanceLaps, "plan.distanceLaps");
        assertFiniteNonNegative(plan.fuelToFinishLiters, "plan.fuelToFinish");
        expect(plan.lapsRemaining).toBe(result.lapsRemaining);
      }
    }
    const median = stintFuelPerLap(state);
    if (median !== null) {
      expect(median.liters).toBeGreaterThan(0);
      expect(Number.isFinite(median.liters)).toBe(true);
    }
  }
  return { left, finished };
}

function monotonicityAllowed(
  race: GeneratedRace,
  index: number,
  prev: LapsLeft,
  next: LapsLeft,
): boolean {
  const frame = race.frames[index];
  const prevFrame = race.frames[index - 1];
  const truth = race.truth[index];
  const prevTruth = race.truth[index - 1];
  if (
    frame === undefined ||
    prevFrame === undefined ||
    truth === undefined ||
    prevTruth === undefined
  ) {
    return true;
  }
  if (truth.sessionNum !== prevTruth.sessionNum) {
    return true;
  }
  if (prev.status !== next.status) {
    return true;
  }
  if (prev.status === "ok" && next.status === "ok" && prev.kind !== next.kind) {
    return true;
  }
  const prevRemain = prevFrame.SessionLapsRemainEx;
  const nextRemain = frame.SessionLapsRemainEx;
  if (
    prevRemain !== undefined &&
    nextRemain !== undefined &&
    nextRemain > prevRemain
  ) {
    return true;
  }
  if (truth.flagShowing !== prevTruth.flagShowing) {
    return true;
  }
  if (truth.timeGap || truth.dt === 0) {
    return true;
  }
  if (next.status === "ok" && next.kind === "timed") {
    return true;
  }
  const flags = frame.SessionFlags ?? 0;
  const prevFlags = prevFrame.SessionFlags ?? 0;
  if (flags !== prevFlags) {
    return true;
  }
  return false;
}

describe("lap tracker properties (EVA-101)", () => {
  it("never throws, and outputs stay finite and non-negative", async () => {
    await fc.assert(
      fc.property(fc.oneof(raceArb, chaosRaceArb), (race) => {
        expect(() => walkRace(race)).not.toThrow();
      }),
      fcParams(),
    );
  });

  it("never plans fewer laps than the reference model says remain", async () => {
    await fc.assert(
      fc.property(raceArb, (race) => {
        const { left } = walkRace(race);
        for (let i = 0; i < race.frames.length; i += 1) {
          const result = left[i];
          const truth = race.truth[i];
          if (result === undefined || truth === undefined) {
            continue;
          }
          if (result.status !== "ok") {
            continue;
          }
          expect(result.lapsRemaining).toBeGreaterThanOrEqual(
            truth.trueLapsRemaining,
          );
        }
      }),
      fcParams(),
    );
  });

  it("finished is never true before the player has taken the checkered flag", async () => {
    await fc.assert(
      fc.property(raceArb, (race) => {
        const { left, finished } = walkRace(race);
        for (let i = 0; i < race.frames.length; i += 1) {
          const truth = race.truth[i];
          const result = left[i];
          if (truth === undefined) {
            continue;
          }
          if (finished[i] === true) {
            expect(truth.playerTookFlag || truth.coolDown).toBe(true);
          }
          if (result?.status === "ok" && result.kind === "checkered") {
            if (result.finished) {
              expect(truth.playerTookFlag || truth.coolDown).toBe(true);
            }
          }
        }
      }),
      fcParams(),
    );
  });

  /**
   * Laps remaining may rise only for a stated reason:
   * - session change (new race)
   * - unknown ↔ ok, or a change of kind (laps / timed / checkered)
   * - SessionLapsRemainEx itself increased
   * - the checkered bit dropped or returned (a returning flag is first
   *   sight for finishing, and can add a lap)
   * - a time gap or a dt 0 sample (clocks reset; EVA-99 errs long)
   * - kind `timed`, whose estimate moves with measured lap times
   * - SessionFlags changed (caution / yellow / checkered)
   * Otherwise a green lap-limited or checkered count is non-increasing:
   * the race is only getting shorter.
   */
  it("laps remaining does not increase without a legitimate reason", async () => {
    await fc.assert(
      fc.property(raceArb, (race) => {
        const { left } = walkRace(race);
        for (let i = 1; i < left.length; i += 1) {
          const prev = left[i - 1];
          const next = left[i];
          if (prev === undefined || next === undefined) {
            continue;
          }
          if (prev.status !== "ok" || next.status !== "ok") {
            continue;
          }
          if (next.lapsRemaining > prev.lapsRemaining) {
            expect(monotonicityAllowed(race, i, prev, next)).toBe(true);
          }
        }
      }),
      fcParams(),
    );
  });

  it("a session change clears the checkered plan", async () => {
    await fc.assert(
      fc.property(raceArb, (race) => {
        if (!race.features.sessionChange) {
          return;
        }
        let state = initialTrackerState({ playerCarIdx: race.playerCarIdx });
        let prevSession = race.frames[0]?.SessionNum;
        for (const frame of race.frames) {
          state = stepTracker(state, frame).state;
          if (
            frame.SessionNum !== undefined &&
            prevSession !== undefined &&
            frame.SessionNum !== prevSession
          ) {
            expect(state.checkered).toBeNull();
            expect(state.lastCheckered).toBeNull();
          }
          prevSession = frame.SessionNum;
        }
      }),
      fcParams(),
    );
  });

  it("cool-down marks the player finished", async () => {
    await fc.assert(
      fc.property(raceArb, (race) => {
        let state = initialTrackerState({ playerCarIdx: race.playerCarIdx });
        for (let i = 0; i < race.frames.length; i += 1) {
          const frame = race.frames[i];
          if (frame === undefined) {
            continue;
          }
          state = stepTracker(state, frame).state;
          if (frame.SessionState === SESSION_STATE.COOL_DOWN) {
            expect(state.checkered).toEqual({
              finished: true,
              leaderTaken: true,
            });
            expect(lapsLeft(state, frame)).toMatchObject({
              kind: "checkered",
              lapsRemaining: 0,
              finished: true,
            });
          }
        }
      }),
      fcParams(),
    );
  });
});

function fuelSafetyHolds(
  planned: readonly number[],
  truth: readonly number[],
): boolean {
  return planned.every((laps, index) => laps >= (truth[index] ?? 0));
}

function eva98ProbeFrames(): TrackerFrame[] {
  // Same shape as the #61 review probe: the player crosses before the flag,
  // the leader takes the flag, the bit drops, the flag returns with the
  // player still P2, then P1 is inherited under halfway without a crossing.
  const at = (
    timeS: number,
    player: number,
    leader: number,
    position: readonly number[],
    flag: boolean,
    extra: Partial<TrackerFrame> = {},
  ): TrackerFrame => ({
    SessionTime: timeS,
    Lap: player < 0.5 && timeS > 1 ? 10 : 9,
    LapDistPct: player,
    FuelLevel: 20,
    SessionNum: 2,
    SessionState: 4,
    SessionFlags: flag ? GREEN_FLAGS | 0x0001 : GREEN_FLAGS,
    SessionLapsRemainEx: 1,
    OnPitRoad: false,
    CarIdxLapDistPct: [player, leader],
    CarIdxPosition: position,
    ...extra,
  });
  const frames: TrackerFrame[] = [
    at(0, 0.96, 0.42, [2, 1], false),
    at(0.1, 0.99, 0.46, [2, 1], false),
    at(0.2, 0.02, 0.5, [2, 1], false),
  ];
  let t = 0.3;
  let player = 0.02;
  let leader = 0.5;
  while (leader < 0.98) {
    player += 0.004;
    leader = Math.min(0.98, leader + 0.006);
    frames.push(at(t, player, leader, [2, 1], false));
    t += 0.1;
  }
  player += 0.004;
  frames.push(at(t, player, 0.02, [2, 1], true));
  t += 0.1;
  while (t < 9.3) {
    player += 0.002;
    leader = Math.min(0.56, leader + 0.004);
    frames.push(at(t, player, leader, [2, 1], true));
    t += 0.1;
  }
  frames.push(at(t, player, 0.58, [2, 1], false));
  t += 0.1;
  player += 0.002;
  frames.push(at(t, player, 0.586, [2, 1], true));
  t += 0.1;
  frames.push(at(t, 0.445, 0.592, [1, 2], true, { SessionLapsRemainEx: 0 }));
  return frames;
}

function dt0Frame(timeS: number, dist: number): TrackerFrame {
  const leader = dist + 0.02 >= 1 ? dist + 0.02 - 1 : dist + 0.02;
  return {
    SessionTime: timeS,
    Lap: dist < 0.5 && timeS >= 0.2 ? 3 : 2,
    LapDistPct: dist,
    FuelLevel: 20,
    SessionNum: 2,
    SessionState: 4,
    SessionFlags: GREEN_FLAGS,
    SessionLapsRemainEx: 32767,
    SessionTimeRemain: 600,
    OnPitRoad: false,
    CarIdxLapDistPct: [dist, leader],
    CarIdxPosition: [2, 1],
    CarIdxLastLapTime: [10, 10],
  };
}

function droppedFrameSamples(): LapSample[] {
  // 20 Hz, 100 s laps, 0.9 s missing, car returns 0.04 lap further on.
  // The recording runs long enough to close more than one lap.
  const hz = 20;
  const lapTimeS = 100;
  const samples: LapSample[] = [];
  for (let i = 0; i <= 330 * hz; i += 1) {
    const t = i / hz;
    if (t > 150 && t < 150.9) {
      continue;
    }
    const progress = 0.1 + t / lapTimeS;
    const whole = Math.floor(progress);
    samples.push({
      SessionTime: t,
      Lap: whole + 1,
      LapDistPct: progress - whole,
      Speed: 50,
      Throttle: 1,
      Brake: 0,
    });
  }
  return samples;
}

describe("independent timed oracle", () => {
  it("counts a leader crossing that lands exactly on zero", () => {
    // Leader on the line, 100 s lap, 100 s left: the next crossing is at
    // 100 s, exactly when the clock hits zero, so the race ends then.
    expect(independentLeaderFinishS(100, 100, 0)).toBe(100);
    expect(
      independentTimedLapsRemaining({
        secondsRemaining: 100,
        leaderLapS: 100,
        playerLapS: 100,
        leaderDist: 0,
        playerDist: 0,
      }),
    ).toBe(1);
  });

  it("adds a lap when the leader crosses just before zero", () => {
    // 100 s left, leader at 0.5: crossings at 50 s (before zero) and 150 s.
    expect(independentLeaderFinishS(100, 100, 0.5)).toBe(150);
    // Player at 0.8 is 20 s from the line, then 120 s and 220 s. The first
    // crossing at or after 150 s is 220 s, the third crossing.
    expect(independentPlayerLapsToFlag(150, 100, 0.8)).toBe(3);
  });

  it("counts the player's crossing when it lands exactly on the finish", () => {
    expect(independentPlayerLapsToFlag(20, 100, 0.8)).toBe(1);
    expect(independentPlayerLapsToFlag(20.0000001, 100, 0.8)).toBe(2);
  });

  it("the fuel-safety check fails when timed laps are undercounted by one", () => {
    const race = generateRace({
      lapLimited: false,
      raceLaps: 3,
      timedSeconds: 22,
      playerLapS: 10,
      leaderLapS: 10,
      otherLapS: 11,
      hz: 10,
      carCount: 2,
      caution: false,
      localYellow: false,
      pit: false,
      pitWithTow: false,
      tow: false,
      droppedFrames: false,
      dt0: false,
      sessionChange: false,
      checkered: false,
      flagDrop: false,
      inheritP1AfterReturn: false,
      leaderSlotMinusOne: false,
    });
    const { left } = walkRace(race);
    const planned: number[] = [];
    const truth: number[] = [];
    for (let i = 0; i < race.frames.length; i += 1) {
      const result = left[i];
      const row = race.truth[i];
      if (result?.status !== "ok" || row === undefined) {
        continue;
      }
      planned.push(result.lapsRemaining);
      truth.push(row.trueLapsRemaining);
    }
    expect(planned.length).toBeGreaterThan(0);
    expect(fuelSafetyHolds(planned, truth)).toBe(true);
    const undercounted = planned.map((laps, index) =>
      laps > 0 && (truth[index] ?? 0) > 0 ? laps - 1 : laps,
    );
    expect(fuelSafetyHolds(undercounted, truth)).toBe(false);
  });
});

describe("known open bugs pinned for later fixes", () => {
  it("EVA-98 setup: the probe returns the flag, then inherits P1 under halfway", () => {
    const frames = eva98ProbeFrames();
    const last = frames[frames.length - 1];
    const returned = frames[frames.length - 2];
    const dropped = frames[frames.length - 3];
    expect(last).toBeDefined();
    expect(returned).toBeDefined();
    expect(dropped).toBeDefined();
    if (last === undefined || returned === undefined || dropped === undefined) {
      return;
    }
    expect(dropped.SessionFlags === GREEN_FLAGS).toBe(true);
    expect(((returned.SessionFlags ?? 0) & 0x0001) !== 0).toBe(true);
    expect(returned.CarIdxPosition).toEqual([2, 1]);
    expect(last.CarIdxPosition).toEqual([1, 2]);
    expect(last.LapDistPct).toBeLessThan(0.5);
    let state = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    for (const frame of frames.slice(0, -1)) {
      state = stepTracker(state, frame).state;
    }
    expect(state.cars[0]?.lastCrossS).not.toBeNull();
    expect(() => stepTracker(state, last)).not.toThrow();
  });

  it("EVA-98: observed finish after P1 is inherited on the frame after the flag returns", () => {
    // Observed on this head: finished true, 0 laps. Desired: finished false,
    // 1 lap. The #61 note's sticky leaderTaken hold is the suggested fix.
    const frames = eva98ProbeFrames();
    let state = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    for (const frame of frames) {
      state = stepTracker(state, frame).state;
    }
    const last = frames[frames.length - 1] as TrackerFrame;
    const left = lapsLeft(state, last);
    expect(state.checkered?.finished).toBe(true);
    expect(left).toMatchObject({
      lapsRemaining: 0,
      finished: true,
    });
  });

  it("EVA-98 setup: generated inherit races run without throwing", async () => {
    await fc.assert(
      fc.property(eva98RaceArb, (race) => {
        expect(race.frames.length).toBe(race.truth.length);
        expect(() => walkRace(race)).not.toThrow();
      }),
      { seed, numRuns: Math.min(numRuns, 12) },
    );
  });

  it("EVA-99 setup: a crossing is recorded before the dt 0 sample", () => {
    let state = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    for (const sample of [
      dt0Frame(0, 0.96),
      dt0Frame(0.1, 0.98),
      dt0Frame(0.2, 0.0),
      dt0Frame(0.3, 0.02),
    ]) {
      state = stepTracker(state, sample).state;
    }
    expect(state.cars[0]?.lastCrossS).not.toBeNull();
    expect(state.cars[0]?.lastDist).toBe(0.02);
  });

  it("EVA-99: observed dt 0 frame clears the car clock's last crossing", () => {
    // Observed: lastCrossS becomes null. Desired: the dt 0 sample is a
    // no-op and lastCrossS stays at the recorded crossing.
    let state = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    for (const sample of [
      dt0Frame(0, 0.96),
      dt0Frame(0.1, 0.98),
      dt0Frame(0.2, 0.0),
      dt0Frame(0.3, 0.02),
    ]) {
      state = stepTracker(state, sample).state;
    }
    const crossedAt = state.cars[0]?.lastCrossS;
    expect(crossedAt).not.toBeNull();
    state = stepTracker(state, dt0Frame(0.3, 0.02)).state;
    expect(state.cars[0]?.lastCrossS).toBeNull();
  });

  it("EVA-99: local yellow currently marks the other car's lap as caution", () => {
    // Observed current behavior: CAUTION_FLAGS includes YELLOW 0x0008, so
    // a local yellow sets startedOnCaution on every car. Whether only a
    // full-course caution should count is still open under EVA-63. This
    // pin records today's behavior; it does not require a product change.
    let state = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    const green: TrackerFrame = {
      SessionTime: 0,
      Lap: 2,
      LapDistPct: 0.2,
      FuelLevel: 20,
      SessionState: 4,
      SessionFlags: GREEN_FLAGS,
      OnPitRoad: false,
      CarIdxLapDistPct: [0.2, 0.4],
      CarIdxPosition: [2, 1],
    };
    state = stepTracker(state, green).state;
    expect(state.cars[1]?.startedOnCaution).toBe(false);
    state = stepTracker(state, {
      ...green,
      SessionTime: 0.1,
      LapDistPct: 0.21,
      SessionFlags: GREEN_FLAGS | 0x0008,
      CarIdxLapDistPct: [0.21, 0.41],
    }).state;
    expect(state.cars[1]?.startedOnCaution).toBe(true);
  });

  it("EVA-100 setup: the dropped-frame recording still splits into laps", () => {
    const split = splitLaps(droppedFrameSamples(), { minSamplesPerLap: 10 });
    expect(split.status).toBe("ok");
    if (split.status !== "ok") {
      return;
    }
    expect(split.laps.length).toBeGreaterThan(0);
    const samples = droppedFrameSamples();
    const gap = samples.some((sample, index) => {
      const prev = samples[index - 1];
      return prev !== undefined && sample.SessionTime - prev.SessionTime > 0.8;
    });
    expect(gap).toBe(true);
  });

  it("EVA-100: observed dropped-frame gap is interpolated with no bridged mark", () => {
    // Observed: every lap has bridged false. Desired: the lap that covers
    // the 0.9 s hole is marked bridged.
    const split = splitLaps(droppedFrameSamples(), { minSamplesPerLap: 10 });
    expect(split.status).toBe("ok");
    if (split.status !== "ok") {
      return;
    }
    expect(split.laps.every((lap) => lap.bridged === false)).toBe(true);
    expect(split.laps.every((lap) => lap.bridgedSamples === 0)).toBe(true);
  });
});

describe("generator covers the requested race events", () => {
  it("can emit caution, local yellow, pit, tow, drops, dt 0 and session change", () => {
    const race = generateRace({
      lapLimited: true,
      raceLaps: 3,
      timedSeconds: 20,
      playerLapS: 10,
      leaderLapS: 9,
      otherLapS: 11,
      hz: 10,
      carCount: 3,
      caution: true,
      localYellow: true,
      pit: true,
      pitWithTow: false,
      tow: true,
      droppedFrames: true,
      dt0: true,
      sessionChange: true,
      checkered: true,
      flagDrop: true,
      inheritP1AfterReturn: false,
      leaderSlotMinusOne: true,
    });
    const flags = race.frames.map((frame) => frame.SessionFlags ?? 0);
    expect(flags.some((flag) => (flag & 0x4000) !== 0)).toBe(true);
    expect(
      flags.some((flag) => (flag & 0x0008) !== 0 || (flag & 0x0100) !== 0),
    ).toBe(true);
    expect(race.frames.some((frame) => frame.OnPitRoad === true)).toBe(true);
    expect(
      race.frames.some(
        (frame) =>
          frame.PlayerCarTowTime !== undefined && frame.PlayerCarTowTime > 0,
      ),
    ).toBe(true);
    expect(race.truth.some((row) => row.timeGap)).toBe(true);
    expect(race.truth.some((row) => row.dt === 0)).toBe(true);
    expect(race.frames.some((frame) => frame.SessionNum === 3)).toBe(true);
    expect(
      race.frames.some((frame) => ((frame.SessionFlags ?? 0) & 0x0001) !== 0),
    ).toBe(true);
    expect(
      race.frames.some((frame) => frame.CarIdxLapDistPct?.includes(-1)),
    ).toBe(true);
  });
});
