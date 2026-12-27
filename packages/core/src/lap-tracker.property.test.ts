/**
 * Property-based tests for the lap tracker (EVA-101).
 *
 * CI uses a fixed seed and a modest run count so the suite stays fast and
 * reproducible. Locally:
 *
 *   FC_SEED=7 FC_NUM_RUNS=400 pnpm --filter @pitcrew/core test src/lap-tracker.property.test.ts
 *
 * Known open bugs are excluded from the passing properties and pinned as
 * deterministic `it.fails` cases so a later fix can flip them:
 *   EVA-98 late-finish hold misses P1 inherited after the flag returns
 *   EVA-99 local-yellow caution scope, and dt 0 clock reset
 *   EVA-100 dropped-frame gaps in lap analysis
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

describe("known open bugs pinned for later fixes", () => {
  it.fails("EVA-98: P1 inherited after the flag returns must not finish the player", async () => {
    await fc.assert(
      fc.property(eva98RaceArb, (race) => {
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
          if (result?.status === "ok") {
            expect(result.lapsRemaining).toBeGreaterThanOrEqual(
              truth.trueLapsRemaining,
            );
          }
        }
      }),
      { seed, numRuns: Math.min(numRuns, 12) },
    );
  });

  it.fails("EVA-98: deterministic probe, flag drop then P1 inherited on the next frame", () => {
    // Same shape as the #61 review probe: leader takes the flag, the bit
    // drops, the flag returns with the player still P2, then P1 is
    // inherited under halfway without a crossing.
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
    let state = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    for (const frame of frames) {
      state = stepTracker(state, frame).state;
    }
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered?.finished).toBe(false);
    expect(lapsLeft(state, last)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it.fails("EVA-99: a dt 0 frame must not drop the car clock's last crossing", () => {
    const frame = (timeS: number, dist: number): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 2,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: 4,
      SessionFlags: GREEN_FLAGS,
      SessionLapsRemainEx: 32767,
      SessionTimeRemain: 600,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist, dist + 0.05 > 1 ? 0.02 : dist + 0.05],
      CarIdxPosition: [2, 1],
      CarIdxLastLapTime: [10, 10],
    });
    let state = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    const samples = [
      frame(0, 0.9),
      frame(0.1, 0.95),
      frame(0.2, 0.02),
      frame(0.3, 0.06),
    ];
    for (const sample of samples) {
      state = stepTracker(state, sample).state;
    }
    const crossedAt = state.cars[0]?.lastCrossS;
    expect(crossedAt).not.toBeNull();
    state = stepTracker(state, frame(0.3, 0.06)).state;
    expect(state.cars[0]?.lastCrossS).toBe(crossedAt);
  });

  it.fails("EVA-99: a local yellow must not mark every car's lap as a full-course caution", () => {
    // Current CAUTION_FLAGS include YELLOW and YELLOW_WAVING. The ticket
    // leaves the product decision to EVA-63; this pins the reviewer note.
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
    state = stepTracker(state, {
      ...green,
      SessionTime: 0.1,
      LapDistPct: 0.21,
      SessionFlags: GREEN_FLAGS | 0x0008,
      CarIdxLapDistPct: [0.21, 0.41],
    }).state;
    expect(state.cars[1]?.startedOnCaution).toBe(false);
  });

  it.fails("EVA-100: a dropped-frame gap inside maxSampleGapS is a hole in splitRuns", () => {
    // 20 Hz, 100 s laps, 0.9 s missing, car returns 0.04 lap further on.
    const hz = 20;
    const lapTimeS = 100;
    const samples: LapSample[] = [];
    for (let i = 0; i <= 8 * hz; i += 1) {
      const t = i / hz;
      if (t > 3 && t < 3.9) {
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
    const split = splitLaps(samples, { minSamplesPerLap: 10 });
    expect(split.status).toBe("ok");
    if (split.status !== "ok") {
      return;
    }
    expect(split.laps.some((lap) => lap.bridged)).toBe(true);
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
