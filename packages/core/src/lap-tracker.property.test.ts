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
 *   Local yellow is pinned as current behavior; whether only a full-course
 *   caution should count is still EVA-63 (EVA-99 item 1, left open).
 * EVA-98 is fixed: inheriting P1 after a dropped flag returns stays
 * unfinished with 1 lap.
 * EVA-99 dt 0 is fixed: a duplicate SessionTime keeps lastCrossS.
 * EVA-100 is fixed: a lap with a dropped-frame gap is marked bridged.
 *
 * Generated races keep the player behind the leader so the flag can be
 * out while the player still has to cross. Before the flag, the
 * lap-limited reference is the leader's count, or the player's own
 * crossings to the leader's finish when that is more. Pit and tow are
 * chaos-only and feed the no-throw property. EVA-106 spreads event
 * times, slows cars under caution, and asserts coverage of the #61
 * late-finish hold, same-time flag changes, and session changes that
 * clear a checkered plan.
 *
 * Coverage floors apply only when FC_NUM_RUNS is at least the CI count
 * (48). Smaller manual runs still check the race invariants, but they
 * are not required to hit every rare generated event.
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
  eva98SpecArb,
  type GeneratedRace,
  GREEN_FLAGS,
  generateEva98Race,
  generateRace,
  independentLeaderFinishS,
  independentPlayerLapsToFlag,
  independentTimedLapsRemaining,
  PLAYER_CAR_IDX,
  raceSpecArb,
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

/**
 * Room for the walks on a busy GitHub runner, where the same 48 took from 2.2
 * to more than 5 s. The limit is there to stop a hang, not to measure speed.
 */
const walkTimeoutMs = Math.max(5_000, numRuns * 400);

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
  planOk: number;
  sessionChangeWithPlan: boolean;
} {
  let state = initialTrackerState({ playerCarIdx: race.playerCarIdx });
  const left: LapsLeft[] = [];
  const finished: boolean[] = [];
  let planOk = 0;
  let sessionChangeWithPlan = false;
  let prevSession = race.frames[0]?.SessionNum;
  for (const frame of race.frames) {
    const hadCheckeredPlan =
      state.checkered !== null || state.lastCheckered !== null;
    const step = stepTracker(state, frame);
    state = step.state;
    if (
      frame.SessionNum !== undefined &&
      prevSession !== undefined &&
      frame.SessionNum !== prevSession
    ) {
      if (hadCheckeredPlan) {
        sessionChangeWithPlan = true;
      }
      expect(state.checkered).toBeNull();
      expect(state.lastCheckered).toBeNull();
    }
    prevSession = frame.SessionNum;
    const result = lapsLeft(state, frame);
    left.push(result);
    finished.push(state.checkered?.finished === true);
    if (frame.SessionState === SESSION_STATE.COOL_DOWN) {
      expect(state.checkered).toEqual({
        finished: true,
        leaderTaken: true,
      });
      expect(result).toMatchObject({
        kind: "checkered",
        lapsRemaining: 0,
        finished: true,
      });
    }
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
        planOk += 1;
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
  return { left, finished, planOk, sessionChangeWithPlan };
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
  if (truth.timeGap) {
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
  /**
   * One walk checks fuel safety, finished-before-flag, the post-flag
   * window, session-change clearing, cool-down, and monotonicity.
   * Laps remaining may rise only for a stated reason:
   * - session change (new race)
   * - unknown ↔ ok, or a change of kind (laps / timed / checkered)
   * - SessionLapsRemainEx itself increased
   * - the checkered bit dropped or returned (a returning flag is first
   *   sight for finishing, and can add a lap)
   * - a time gap (clocks reset)
   * - kind `timed`, whose estimate moves with measured lap times
   * - SessionFlags changed (caution / yellow / checkered)
   * Otherwise a green lap-limited or checkered count is non-increasing:
   * the race is only getting shorter.
   */
  it(
    "holds fuel, finish, and output invariants on one walk of each race",
    async () => {
      let checked = 0;
      let seen = 0;
      let postFlagFrames = 0;
      let followerFrames = 0;
      let lateFinishHoldRuns = 0;
      let dropAfterCrossing = 0;
      let dt0AfterCrossing = 0;
      let dt0NearCrossing = 0;
      let sameTimeFlagChanges = 0;
      let sessionChangeWithPlan = 0;
      let planOkRuns = 0;
      await fc.assert(
        fc.property(raceSpecArb, (spec) => {
          const race = generateRace(spec);
          const {
            left,
            finished,
            planOk,
            sessionChangeWithPlan: clearedPlan,
          } = walkRace(race);
          if (planOk > 0) {
            planOkRuns += 1;
          }
          if (clearedPlan) {
            sessionChangeWithPlan += 1;
          }
          let sawCrossing = false;
          let inheritBeforeCross = false;
          let flagDropped = false;
          let flagReturned = false;
          let sessionNum = race.truth[0]?.sessionNum;
          for (let i = 0; i < race.frames.length; i += 1) {
            const frame = race.frames[i];
            const truth = race.truth[i];
            const result = left[i];
            if (
              frame === undefined ||
              truth === undefined ||
              result === undefined
            ) {
              continue;
            }
            seen += 1;
            if (truth.sessionNum !== sessionNum) {
              sawCrossing = false;
              flagDropped = false;
              flagReturned = false;
              sessionNum = truth.sessionNum;
            }
            if (i > 0 && truth.timeGap && sawCrossing) {
              dropAfterCrossing += 1;
            }
            if (truth.dt === 0) {
              if (sawCrossing) {
                dt0AfterCrossing += 1;
              }
              const nearPlayer =
                truth.playerDist >= 0.9 || truth.playerDist <= 0.1;
              const nearLeader =
                truth.leaderDist >= 0.9 || truth.leaderDist <= 0.1;
              if (nearPlayer || nearLeader) {
                dt0NearCrossing += 1;
              }
              const prevDt0 = race.frames[i - 1];
              if (
                prevDt0 !== undefined &&
                ((frame.SessionFlags ?? 0) !== (prevDt0.SessionFlags ?? 0) ||
                  frame.OnPitRoad !== prevDt0.OnPitRoad)
              ) {
                sameTimeFlagChanges += 1;
              }
            }
            const prevFrame = i > 0 ? race.frames[i - 1] : undefined;
            const prevTruth = i > 0 ? race.truth[i - 1] : undefined;
            if (prevTruth?.flagShowing && !truth.flagShowing) {
              flagDropped = true;
            }
            if (flagDropped && truth.flagShowing) {
              flagReturned = true;
            }
            if (
              prevFrame !== undefined &&
              truth.leaderTookFlag &&
              flagReturned &&
              frame.CarIdxPosition?.[0] === 1 &&
              prevFrame.CarIdxPosition?.[0] !== 1 &&
              !truth.playerTookFlag
            ) {
              inheritBeforeCross = true;
            }
            if (truth.anyCrossed) {
              sawCrossing = true;
            }
            if (frame.CarIdxPosition?.[0] !== 1) {
              followerFrames += 1;
            }
            if (truth.leaderTookFlag && !truth.playerTookFlag) {
              postFlagFrames += 1;
              expect(finished[i]).toBe(false);
              if (result.status === "ok") {
                expect(result.lapsRemaining).toBeGreaterThanOrEqual(1);
              }
            }
            if (finished[i] === true) {
              expect(truth.playerTookFlag || truth.coolDown).toBe(true);
            }
            if (result.status !== "ok") {
              continue;
            }
            checked += 1;
            expect(
              fuelSafetyHolds(
                [result.lapsRemaining],
                [truth.trueLapsRemaining],
              ),
            ).toBe(true);
            if (i > 0) {
              const prev = left[i - 1];
              if (
                prev?.status === "ok" &&
                result.lapsRemaining > prev.lapsRemaining
              ) {
                expect(monotonicityAllowed(race, i, prev, result)).toBe(true);
              }
            }
          }
          if (inheritBeforeCross) {
            lateFinishHoldRuns += 1;
          }
        }),
        fcParams(),
      );
      expect(seen).toBeGreaterThan(0);
      expect(checked / seen).toBeGreaterThan(0.5);
      expect(followerFrames).toBeGreaterThan(0);
      expect(postFlagFrames).toBeGreaterThan(0);
      // Small-run policy: apply coverage floors only at the CI run count
      // or above. A short FC_NUM_RUNS sample can miss a rare event.
      if (numRuns >= CI_RUNS) {
        expect(lateFinishHoldRuns).toBeGreaterThanOrEqual(
          Math.max(1, Math.floor(numRuns / 12)),
        );
        expect(dropAfterCrossing).toBeGreaterThan(0);
        expect(dt0AfterCrossing).toBeGreaterThan(0);
        expect(dt0NearCrossing).toBeGreaterThan(0);
        expect(sameTimeFlagChanges).toBeGreaterThan(0);
        expect(sessionChangeWithPlan).toBeGreaterThan(0);
        // Across seeds 1, 7, 42, 2026 and the CI seed, at least 47 of 48
        // runs reached planFuel ok. Keep a floor well below that.
        expect(planOkRuns).toBeGreaterThanOrEqual(
          Math.max(1, Math.floor(numRuns * 0.7)),
        );
      }
    },
    walkTimeoutMs,
  );

  it(
    "chaos pit and tow races stay finite and do not throw",
    async () => {
      await fc.assert(
        fc.property(raceSpecArb, (spec) => {
          const race = generateRace({
            ...spec,
            pit: true,
            pitWithTow: true,
            tow: true,
            lateFinishHold: false,
          });
          expect(() => walkRace(race)).not.toThrow();
        }),
        fcParams(),
      );
    },
    walkTimeoutMs,
  );

  it("a session change after the flag clears the checkered plan", () => {
    const flagged = generateRace({
      lapLimited: true,
      raceLaps: 3,
      timedSeconds: 20,
      playerLapS: 10,
      leaderLapS: 9,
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
      checkered: true,
      flagDrop: false,
      inheritP1AfterReturn: false,
      inheritP1OnReturn: false,
      leaderSlotMinusOne: false,
    });
    let state = initialTrackerState({ playerCarIdx: 0 });
    let sawFlag = false;
    for (const frame of flagged.frames) {
      state = stepTracker(state, frame).state;
      if (state.lastCheckered !== null) {
        sawFlag = true;
        break;
      }
    }
    expect(sawFlag).toBe(true);
    const next = flagged.frames.find((frame) => frame.SessionNum === 2);
    expect(next).toBeDefined();
    if (next === undefined) {
      return;
    }
    const changed = stepTracker(state, {
      ...next,
      SessionNum: 3,
      SessionTime: next.SessionTime + 0.1,
    });
    expect(changed.state.checkered).toBeNull();
    expect(changed.state.lastCheckered).toBeNull();
  });

  it("a returning flag that inherits P1 on the return frame stays unfinished", () => {
    // This is the #61 hold, not EVA-98: P1 is inherited on the returning
    // frame, the player is under halfway, and the crossing is more than 5 s
    // old. Removing suppressLateFinish finishes the player here.
    const race = generateRace({
      lapLimited: true,
      raceLaps: 3,
      timedSeconds: 24,
      playerLapS: 22,
      leaderLapS: 8,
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
      checkered: true,
      flagDrop: true,
      inheritP1AfterReturn: false,
      inheritP1OnReturn: true,
      leaderSlotMinusOne: false,
    });
    const { left, finished } = walkRace(race);
    let sawReturnInherit = false;
    for (let i = 1; i < race.frames.length; i += 1) {
      const frame = race.frames[i];
      const prev = race.frames[i - 1];
      const truth = race.truth[i];
      if (frame === undefined || prev === undefined || truth === undefined) {
        continue;
      }
      const returned =
        ((prev.SessionFlags ?? 0) & 0x0001) === 0 &&
        ((frame.SessionFlags ?? 0) & 0x0001) !== 0 &&
        truth.leaderTookFlag;
      if (
        returned &&
        frame.CarIdxPosition?.[0] === 1 &&
        frame.LapDistPct < 0.5
      ) {
        sawReturnInherit = true;
        expect(finished[i]).toBe(false);
        expect(left[i]).toMatchObject({ lapsRemaining: 1, finished: false });
      }
    }
    expect(sawReturnInherit).toBe(true);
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
  leader = 0.02;
  const flagAt = t;
  while (t < flagAt + 6.2 || leader < 0.56) {
    player = Math.min(0.42, player + 0.002);
    leader = Math.min(0.62, leader + 0.004);
    frames.push(at(t, player, leader, [2, 1], true));
    t += 0.1;
  }
  leader = Math.min(0.62, leader + 0.004);
  frames.push(at(t, player, leader, [2, 1], false));
  t += 0.1;
  player += 0.002;
  leader = Math.min(0.66, leader + 0.004);
  frames.push(at(t, player, leader, [2, 1], true));
  t += 0.1;
  player += 0.002;
  leader = Math.min(0.7, leader + 0.004);
  frames.push(at(t, player, leader, [1, 2], true, { SessionLapsRemainEx: 0 }));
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
  // 20 Hz, 100 s laps, 0.9 s missing. The car returns 0.009 lap further on.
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
      inheritP1OnReturn: false,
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

  it("EVA-98: P1 inherited on the frame after the flag returns stays unfinished", () => {
    const frames = eva98ProbeFrames();
    let state = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    for (const frame of frames) {
      state = stepTracker(state, frame).state;
    }
    const last = frames[frames.length - 1] as TrackerFrame;
    const left = lapsLeft(state, last);
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(left).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("EVA-98 setup: generated races inherit P1 after the flag returns", async () => {
    await fc.assert(
      fc.property(eva98SpecArb, (spec) => {
        const race = generateEva98Race(spec);
        expect(race.frames.length).toBe(race.truth.length);
        expect(() => walkRace(race)).not.toThrow();
        const returnedAt = race.frames.findIndex((frame, index) => {
          const prev = race.frames[index - 1];
          const earlierFlag = race.frames
            .slice(0, index)
            .some((item) => ((item.SessionFlags ?? 0) & 0x0001) !== 0);
          return (
            earlierFlag &&
            prev !== undefined &&
            ((prev.SessionFlags ?? 0) & 0x0001) === 0 &&
            ((frame.SessionFlags ?? 0) & 0x0001) !== 0 &&
            race.truth[index]?.leaderTookFlag === true
          );
        });
        expect(returnedAt).toBeGreaterThan(0);
        const later = race.frames
          .slice(returnedAt + 1)
          .find(
            (frame) =>
              frame.CarIdxPosition?.[0] === 1 && frame.LapDistPct < 0.5,
          );
        expect(later).toBeDefined();
      }),
      { seed, numRuns: Math.min(numRuns, 12) },
    );
  });

  it("EVA-98: generated inherit-after-return races keep the player unfinished", async () => {
    await fc.assert(
      fc.property(eva98SpecArb, (spec) => {
        const race = generateEva98Race(spec);
        const { left, finished } = walkRace(race);
        let sawInherit = false;
        for (let i = 0; i < race.frames.length; i += 1) {
          const frame = race.frames[i];
          const truth = race.truth[i];
          const result = left[i];
          if (
            frame === undefined ||
            truth === undefined ||
            result?.status !== "ok"
          ) {
            continue;
          }
          if (truth.leaderTookFlag && !truth.playerTookFlag) {
            expect(finished[i]).toBe(false);
            expect(result.lapsRemaining).toBeGreaterThanOrEqual(1);
            if (frame.CarIdxPosition?.[0] === 1 && frame.LapDistPct < 0.5) {
              sawInherit = true;
              expect(result).toMatchObject({
                lapsRemaining: 1,
                finished: false,
              });
            }
          }
        }
        expect(sawInherit).toBe(true);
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

  it("EVA-99: a dt 0 frame keeps the car clock's last crossing", () => {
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
    expect(state.cars[0]?.lastCrossS).toBe(crossedAt);
    expect(state.cars[0]?.lastDist).toBe(0.02);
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

    let waving = initialTrackerState({ playerCarIdx: PLAYER_CAR_IDX });
    waving = stepTracker(waving, green).state;
    expect(waving.cars[1]?.startedOnCaution).toBe(false);
    waving = stepTracker(waving, {
      ...green,
      SessionTime: 0.1,
      LapDistPct: 0.21,
      SessionFlags: GREEN_FLAGS | 0x0100,
      CarIdxLapDistPct: [0.21, 0.41],
    }).state;
    expect(waving.cars[1]?.startedOnCaution).toBe(true);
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

  it("EVA-100: the lap with a dropped-frame gap is marked bridged", () => {
    // Progress is 0.1 + t / 100, so the lines are at 90, 190 and 290 and the
    // hole after t = 150 is in the first of the two laps. At 20 Hz the 0.9 s
    // from 150.00 to 150.90 is 18 intervals: 17 frames missing.
    const split = splitLaps(droppedFrameSamples(), { minSamplesPerLap: 10 });
    expect(split.status).toBe("ok");
    if (split.status !== "ok") {
      return;
    }
    expect(split.laps.map((lap) => lap.bridged)).toEqual([true, false]);
    expect(split.laps.map((lap) => lap.bridgedSamples)).toEqual([17, 0]);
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
      sessionChange: false,
      checkered: true,
      flagDrop: true,
      inheritP1AfterReturn: false,
      inheritP1OnReturn: true,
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
    const changed = generateRace({
      lapLimited: true,
      raceLaps: 3,
      timedSeconds: 20,
      playerLapS: 10,
      leaderLapS: 9,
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
      sessionChange: true,
      checkered: true,
      flagDrop: false,
      inheritP1AfterReturn: false,
      inheritP1OnReturn: false,
      leaderSlotMinusOne: false,
    });
    expect(changed.frames.some((frame) => frame.SessionNum === 3)).toBe(true);
    expect(
      race.frames.some((frame) => ((frame.SessionFlags ?? 0) & 0x0001) !== 0),
    ).toBe(true);
    expect(
      race.frames.some((frame) => frame.CarIdxLapDistPct?.includes(-1)),
    ).toBe(true);
  });
});
