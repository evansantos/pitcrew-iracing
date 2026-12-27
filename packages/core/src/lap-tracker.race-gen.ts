/**
 * Race-sequence generators and a reference model for the lap-tracker
 * property suite (EVA-101).
 *
 * The model is computed from the generated physics, not from tracker state.
 * Timed remaining laps are counted from crossing times on the synthetic
 * clock. They do not call `timedRaceEndSeconds` or `playerLapsToFlag`.
 * Frames reuse the same SDK field names as `lap-tracker.test.ts`. Distance
 * steps stay at or below 0.04 so a wrap is a crossing, not a jump.
 *
 * `raceArb` keeps the player behind the leader, so the flag can be out
 * while the player still has to cross. Before the flag, the lap-limited
 * reference follows the leader's count, which leaves the EVA-63 RemainEx
 * question alone. Pit and tow live on `chaosRaceArb`, which is used only
 * for the no-throw property.
 */

import * as fc from "fast-check";
import {
  CAUTION_FLAGS,
  CHECKERED_FLAG,
  SESSION_STATE,
  TRACK_SURFACE,
  type TrackerFrame,
} from "./lap-tracker.js";
import { NOT_LAP_LIMITED } from "./telemetry.js";

export const GREEN_FLAGS = 0x0004 | 0x80000000;
export const PLAYER_CAR_IDX = 0;

export interface RaceFeatures {
  caution: boolean;
  localYellow: boolean;
  pit: boolean;
  tow: boolean;
  droppedFrames: boolean;
  dt0: boolean;
  sessionChange: boolean;
  checkered: boolean;
  flagDrop: boolean;
  inheritP1AfterReturn: boolean;
  inheritP1OnReturn: boolean;
  leaderSlotMinusOne: boolean;
}

export interface FrameTruth {
  sessionNum: number;
  playerCompletedLaps: number;
  playerCrossed: boolean;
  leaderTookFlag: boolean;
  playerTookFlag: boolean;
  coolDown: boolean;
  flagShowing: boolean;
  trueLapsRemaining: number;
  playerDist: number;
  leaderDist: number;
  dt: number | null;
  timeGap: boolean;
}

export interface GeneratedRace {
  frames: TrackerFrame[];
  truth: FrameTruth[];
  features: RaceFeatures;
  playerCarIdx: number;
  lapLimited: boolean;
  raceLaps: number;
  playerLapS: number;
  leaderLapS: number;
}

export interface RaceSpec {
  lapLimited: boolean;
  raceLaps: number;
  timedSeconds: number;
  playerLapS: number;
  leaderLapS: number;
  otherLapS: number;
  hz: number;
  carCount: number;
  caution: boolean;
  localYellow: boolean;
  pit: boolean;
  pitWithTow: boolean;
  tow: boolean;
  droppedFrames: boolean;
  dt0: boolean;
  sessionChange: boolean;
  checkered: boolean;
  flagDrop: boolean;
  inheritP1AfterReturn: boolean;
  inheritP1OnReturn: boolean;
  leaderSlotMinusOne: boolean;
}

interface Car {
  dist: number;
  lapS: number;
  completed: number;
  lastLapS: number;
}

function clampDist(dist: number): number {
  if (dist >= 1) {
    return dist - Math.floor(dist);
  }
  if (dist < 0) {
    return 0;
  }
  return dist;
}

function positionsOf(cars: readonly Car[]): number[] {
  const order = cars
    .map((car, idx) => ({ idx, score: car.completed + car.dist }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx);
  const positions = Array.from({ length: cars.length }, () => 0);
  order.forEach((entry, rank) => {
    positions[entry.idx] = rank + 1;
  });
  return positions;
}

function leaderIndex(positions: readonly number[]): number {
  const idx = positions.indexOf(1);
  return Math.max(idx, 0);
}

function advance(car: Car, dt: number): boolean {
  if (dt <= 0) {
    return false;
  }
  car.dist += dt / car.lapS;
  if (car.dist >= 1) {
    car.dist -= 1;
    car.completed += 1;
    car.lastLapS = car.lapS;
    return true;
  }
  return false;
}

/**
 * Seconds until the leader's first line crossing at or after the clock
 * reaches zero. Counted from lap progress, not from the production planner.
 * A crossing exactly at zero ends the race.
 */
export function independentLeaderFinishS(
  secondsRemaining: number,
  leaderLapS: number,
  leaderDist: number,
): number {
  const frac = leaderDist >= 1 ? 0 : leaderDist;
  let finishS = (1 - frac) * leaderLapS;
  // 1e-9 s absorbs binary rounding on the synthetic clock. It is not the
  // production planner's EPSILON.
  while (finishS + 1e-9 < secondsRemaining) {
    finishS += leaderLapS;
  }
  return finishS;
}

/**
 * Player line crossings until the first one at or after `endS`, including
 * the crossing that finishes the current lap.
 */
export function independentPlayerLapsToFlag(
  endS: number,
  playerLapS: number,
  playerDist: number,
): number {
  const frac = playerDist >= 1 ? 0 : playerDist;
  let crossingS = (1 - frac) * playerLapS;
  let laps = 1;
  while (crossingS + 1e-9 < endS) {
    crossingS += playerLapS;
    laps += 1;
  }
  return laps;
}

export function independentTimedLapsRemaining(args: {
  secondsRemaining: number;
  leaderLapS: number;
  playerLapS: number;
  leaderDist: number;
  playerDist: number;
}): number {
  const endS = independentLeaderFinishS(
    args.secondsRemaining,
    args.leaderLapS,
    args.leaderDist,
  );
  return independentPlayerLapsToFlag(endS, args.playerLapS, args.playerDist);
}

function remainingFromTruth(args: {
  playerTookFlag: boolean;
  leaderTookFlag: boolean;
  lapLimited: boolean;
  raceLaps: number;
  playerCompleted: number;
  timedSecondsRemaining: number;
  leaderLapS: number;
  playerLapS: number;
  leaderDist: number;
  playerDist: number;
  leaderCompleted: number;
}): number {
  if (args.playerTookFlag) {
    return 0;
  }
  if (args.leaderTookFlag) {
    return 1;
  }
  if (args.lapLimited) {
    // Follow the leader's count before the flag. A player who is behind
    // can still owe more laps; that RemainEx question is EVA-63.
    return Math.max(0, args.raceLaps - args.leaderCompleted);
  }
  return independentTimedLapsRemaining({
    secondsRemaining: args.timedSecondsRemaining,
    leaderLapS: args.leaderLapS,
    playerLapS: args.playerLapS,
    leaderDist: args.leaderDist,
    playerDist: args.playerDist,
  });
}

function flagsFor(args: {
  caution: boolean;
  localYellow: "none" | "yellow" | "waving";
  checkered: boolean;
}): number {
  let flags = GREEN_FLAGS;
  if (args.caution) {
    flags |= CAUTION_FLAGS.CAUTION;
  }
  if (args.localYellow === "yellow") {
    flags |= CAUTION_FLAGS.YELLOW;
  } else if (args.localYellow === "waving") {
    flags |= CAUTION_FLAGS.YELLOW_WAVING;
  }
  if (args.checkered) {
    flags |= CHECKERED_FLAG;
  }
  return flags;
}

/**
 * Build a short synthetic race. Lap times are a few seconds so a 10 Hz
 * sequence stays well under the default 0.05 distance step.
 */
export function generateRace(spec: RaceSpec): GeneratedRace {
  const hz = spec.hz;
  const dt = 1 / hz;
  const carCount = Math.max(2, spec.carCount);
  const cars: Car[] = Array.from({ length: carCount }, (_, idx) => ({
    dist: idx === 0 ? 0.18 : idx === 1 ? 0.42 : 0.08 + idx * 0.03,
    lapS:
      idx === 0
        ? Math.max(spec.playerLapS, spec.leaderLapS)
        : idx === 1
          ? spec.leaderLapS
          : Math.max(spec.otherLapS, spec.leaderLapS),
    completed: 0,
    lastLapS: -1,
  }));

  const features: RaceFeatures = {
    caution: spec.caution,
    localYellow: spec.localYellow,
    pit: spec.pit,
    tow: spec.tow || spec.pitWithTow,
    droppedFrames: spec.droppedFrames,
    dt0: spec.dt0,
    sessionChange: spec.sessionChange,
    checkered: spec.checkered,
    flagDrop: spec.flagDrop,
    inheritP1AfterReturn: spec.inheritP1AfterReturn,
    inheritP1OnReturn: spec.inheritP1OnReturn,
    leaderSlotMinusOne: spec.leaderSlotMinusOne,
  };

  const frames: TrackerFrame[] = [];
  const truth: FrameTruth[] = [];

  let timeS = 0;
  let sessionNum = 2;
  let fuel = 60;
  let playerLap = 1;
  let leaderTookFlag = false;
  let playerTookFlag = false;
  let flagShowing = false;
  let flagShownFrames = 0;
  let dropHold = 0;
  let droppedOnce = false;
  let returned = false;
  let inheritArmed = false;
  let inheritDelay = 0;
  let coolDown = false;
  let finishHoldS = 0;
  let cautionLeft = 0;
  let yellowLeft = 0;
  let yellowKind: "none" | "yellow" | "waving" = "none";
  let pitLeft = 0;
  let towLeft = 0;
  let onPit = false;
  let dropDone = false;
  let dt0Done = false;
  let sessionChangeDone = false;
  let cautionDone = false;
  let yellowDone = false;
  let pitDone = false;
  let towDone = false;
  let prevTime: number | null = null;

  const raceSeconds =
    (spec.lapLimited
      ? spec.raceLaps * Math.max(spec.leaderLapS, spec.playerLapS) + 14
      : spec.timedSeconds + Math.max(spec.leaderLapS, spec.playerLapS) + 14) *
    (spec.sessionChange ? 2 : 1);
  const maxFrames = Math.round(hz * raceSeconds);
  const midRaceFrame = 20;

  const emit = (opts: {
    time: number;
    dtUsed: number | null;
    playerCrossed: boolean;
    leaderCrossed: boolean;
    hideLeader: boolean;
  }): void => {
    const positions = positionsOf(cars);
    const leader = leaderIndex(positions);
    const leaderCar = cars[leader] ?? cars[0];
    const player = cars[0];
    if (player === undefined || leaderCar === undefined) {
      throw new Error("race generator produced no cars");
    }

    if (!leaderTookFlag) {
      // A lap-limited race ends when the leader completes the distance, flag
      // bit or not. Leaving RemainEx at 0 with no flag is not a real finish.
      const leaderFinishedRace = spec.lapLimited
        ? leaderCar.completed >= spec.raceLaps
        : spec.checkered &&
          opts.time >= spec.timedSeconds &&
          opts.leaderCrossed;
      if (leaderFinishedRace) {
        leaderTookFlag = true;
        flagShowing = true;
      }
    }

    if (flagShowing) {
      flagShownFrames += 1;
    }
    if (
      spec.flagDrop &&
      leaderTookFlag &&
      flagShowing &&
      !droppedOnce &&
      flagShownFrames >
        (spec.inheritP1AfterReturn || spec.inheritP1OnReturn
          ? Math.round(5.5 * hz)
          : 6) &&
      (!(spec.inheritP1AfterReturn || spec.inheritP1OnReturn) ||
        leaderCar.dist > 0.55)
    ) {
      // Hold the flag for more than 5 s so a later return is outside the
      // recent-crossing window.
      flagShowing = false;
      dropHold = 1;
      droppedOnce = true;
    } else if (dropHold > 0) {
      dropHold -= 1;
      if (dropHold === 0) {
        flagShowing = true;
        returned = true;
        if (spec.inheritP1OnReturn) {
          inheritArmed = true;
        }
        if (spec.inheritP1AfterReturn) {
          inheritDelay = 2;
        }
      }
    }

    if (inheritDelay > 0) {
      inheritDelay -= 1;
      if (inheritDelay === 0) {
        inheritArmed = true;
      }
    }

    let emitPositions = positions;
    if (inheritArmed && returned && flagShowing) {
      emitPositions = positions.map((pos, idx) => {
        if (idx === 0) {
          return 1;
        }
        if (pos === 1) {
          return 2;
        }
        return pos;
      });
    }

    // Once the leader has taken the flag, the next player crossing finishes
    // them even if the checkered bit is down on that sample.
    if (opts.playerCrossed && leaderTookFlag) {
      playerTookFlag = true;
    }
    if (playerTookFlag) {
      finishHoldS += opts.dtUsed ?? 0;
      if (finishHoldS >= 1) {
        coolDown = true;
      }
    }

    const timedRemaining = spec.lapLimited
      ? 3600 - opts.time
      : Math.max(0, spec.timedSeconds - opts.time);
    const remainEx = spec.lapLimited
      ? Math.max(0, spec.raceLaps - leaderCar.completed)
      : NOT_LAP_LIMITED;
    const dists = cars.map((car, idx) =>
      opts.hideLeader && idx === leader ? -1 : clampDist(car.dist),
    );
    const frame: TrackerFrame = {
      SessionTime: opts.time,
      Lap: playerLap,
      LapDistPct: clampDist(player.dist),
      FuelLevel: Math.max(0.5, fuel),
      SessionNum: sessionNum,
      SessionState: coolDown
        ? SESSION_STATE.COOL_DOWN
        : flagShowing
          ? SESSION_STATE.CHECKERED
          : SESSION_STATE.RACING,
      SessionFlags: flagsFor({
        caution: cautionLeft > 0,
        localYellow: yellowLeft > 0 ? yellowKind : "none",
        checkered: flagShowing,
      }),
      SessionTimeRemain: timedRemaining,
      SessionLapsRemainEx: remainEx,
      OnPitRoad: onPit,
      PlayerCarInPitStall: onPit && pitLeft > 1,
      PlayerTrackSurface: onPit
        ? TRACK_SURFACE.IN_PIT_STALL
        : TRACK_SURFACE.ON_TRACK,
      CarIdxOnPitRoad: cars.map((_, idx) => idx === 0 && onPit),
      CarIdxLapDistPct: dists,
      CarIdxPosition: emitPositions,
      CarIdxLastLapTime: cars.map((car) => car.lastLapS),
    };
    if (towLeft > 0) {
      frame.PlayerCarTowTime = towLeft / hz;
    }

    const gap =
      prevTime === null
        ? false
        : opts.time - prevTime > 1 || opts.time < prevTime;
    frames.push(frame);
    truth.push({
      sessionNum,
      playerCompletedLaps: player.completed,
      playerCrossed: opts.playerCrossed,
      leaderTookFlag,
      playerTookFlag,
      coolDown,
      flagShowing,
      trueLapsRemaining: remainingFromTruth({
        playerTookFlag,
        leaderTookFlag,
        lapLimited: spec.lapLimited,
        raceLaps: spec.raceLaps,
        playerCompleted: player.completed,
        timedSecondsRemaining: timedRemaining,
        leaderLapS: leaderCar.lapS,
        playerLapS: player.lapS,
        leaderDist: leaderCar.dist,
        playerDist: player.dist,
        leaderCompleted: leaderCar.completed,
      }),
      playerDist: player.dist,
      leaderDist: leaderCar.dist,
      dt: opts.dtUsed,
      timeGap: gap,
    });
    prevTime = opts.time;
  };

  emit({
    time: 0,
    dtUsed: null,
    playerCrossed: false,
    leaderCrossed: false,
    hideLeader: false,
  });

  for (let i = 1; i < maxFrames; i += 1) {
    if (coolDown) {
      break;
    }

    if (spec.caution && !cautionDone && i === midRaceFrame) {
      cautionLeft = hz;
      cautionDone = true;
    }
    if (spec.localYellow && !yellowDone && i === midRaceFrame + 2) {
      yellowLeft = Math.max(2, Math.floor(hz / 2));
      yellowKind = i % 2 === 0 ? "yellow" : "waving";
      yellowDone = true;
    }
    if (spec.pit && !pitDone && i === midRaceFrame + 4) {
      pitLeft = Math.max(3, Math.floor(hz / 2));
      onPit = true;
      pitDone = true;
      if (spec.pitWithTow) {
        towLeft = hz;
      }
    }
    if (spec.tow && !towDone && i === midRaceFrame + 30 && !onPit) {
      towLeft = hz;
      const player = cars[0];
      if (player !== undefined) {
        // Stay on the same lap so a tow cannot invent a missed wrap.
        player.dist = 0.18;
      }
      towDone = true;
    }
    if (spec.sessionChange && !sessionChangeDone && i === midRaceFrame + 8) {
      sessionNum = 3;
      sessionChangeDone = true;
      leaderTookFlag = false;
      playerTookFlag = false;
      flagShowing = false;
      flagShownFrames = 0;
      dropHold = 0;
      droppedOnce = false;
      returned = false;
      inheritArmed = false;
      inheritDelay = 0;
      coolDown = false;
      finishHoldS = 0;
      for (let idx = 0; idx < cars.length; idx += 1) {
        const car = cars[idx];
        if (car === undefined) {
          continue;
        }
        car.completed = 0;
        car.lastLapS = -1;
        car.dist = idx === 0 ? 0.18 : idx === 1 ? 0.42 : 0.08 + idx * 0.03;
      }
      playerLap = 1;
      fuel = 60;
    }

    let stepDt = dt;
    let emitTime = timeS + dt;
    if (spec.droppedFrames && !dropDone && i === midRaceFrame + 10) {
      stepDt = 1.4;
      emitTime = timeS + 1.4;
      dropDone = true;
    }

    if (spec.dt0 && !dt0Done && i === midRaceFrame + 12) {
      emit({
        time: timeS,
        dtUsed: 0,
        playerCrossed: false,
        leaderCrossed: false,
        hideLeader: false,
      });
      dt0Done = true;
    }

    timeS = emitTime;
    let playerCrossed = false;
    let leaderCrossed = false;
    const leaderBefore = leaderIndex(positionsOf(cars));
    for (let c = 0; c < cars.length; c += 1) {
      const car = cars[c];
      if (car === undefined) {
        continue;
      }
      if (onPit && c === 0) {
        continue;
      }
      const crossed = advance(car, stepDt);
      if (c === 0 && crossed) {
        playerCrossed = true;
        playerLap += 1;
      }
      if (c === leaderBefore && crossed) {
        leaderCrossed = true;
      }
    }
    if (onPit) {
      fuel = Math.min(90, fuel + 4);
    } else {
      fuel = Math.max(0.5, fuel - (2.4 * stepDt) / spec.playerLapS);
    }

    if (cautionLeft > 0) {
      cautionLeft -= 1;
    }
    if (yellowLeft > 0) {
      yellowLeft -= 1;
    }
    if (pitLeft > 0) {
      pitLeft -= 1;
      if (pitLeft === 0) {
        onPit = false;
      }
    }
    if (towLeft > 0) {
      towLeft -= 1;
    }

    const hideLeader = spec.leaderSlotMinusOne && leaderTookFlag;

    emit({
      time: timeS,
      dtUsed: stepDt,
      playerCrossed,
      leaderCrossed,
      hideLeader,
    });
  }

  return {
    frames,
    truth,
    features,
    playerCarIdx: PLAYER_CAR_IDX,
    lapLimited: spec.lapLimited,
    raceLaps: spec.raceLaps,
    playerLapS: spec.playerLapS,
    leaderLapS: spec.leaderLapS,
  };
}

const lapTimeArb = fc.integer({ min: 8, max: 12 });

export const raceSpecArb: fc.Arbitrary<RaceSpec> = fc.record({
  lapLimited: fc.boolean(),
  raceLaps: fc.integer({ min: 3, max: 5 }),
  timedSeconds: fc.integer({ min: 18, max: 28 }),
  playerLapS: lapTimeArb,
  leaderLapS: lapTimeArb,
  otherLapS: lapTimeArb,
  hz: fc.constantFrom(5, 8),
  carCount: fc.constantFrom(2, 3),
  caution: fc.boolean(),
  localYellow: fc.boolean(),
  pit: fc.constant(false),
  pitWithTow: fc.constant(false),
  tow: fc.constant(false),
  droppedFrames: fc.boolean(),
  dt0: fc.boolean(),
  sessionChange: fc.boolean(),
  checkered: fc.boolean(),
  flagDrop: fc.boolean(),
  inheritP1AfterReturn: fc.constant(false),
  inheritP1OnReturn: fc.boolean(),
  leaderSlotMinusOne: fc.boolean(),
});

export const raceArb: fc.Arbitrary<GeneratedRace> =
  raceSpecArb.map(generateRace);

/** Pit and tow sequences: the player can fall a lap behind the leader. */
export const chaosRaceArb: fc.Arbitrary<GeneratedRace> = raceSpecArb
  .map((spec) => ({
    ...spec,
    pit: true,
    pitWithTow: spec.pitWithTow,
    tow: true,
  }))
  .map(generateRace);

/**
 * EVA-98 shape: the flag stays out for more than 5 s, the old leader is
 * past halfway, the flag returns with the player still P2, and P1 is
 * inherited on a later frame. The player's own crossing is more than 5 s
 * old, so a finish here is the late-leader path, not playerCrossedRecently.
 */
export const eva98RaceArb: fc.Arbitrary<GeneratedRace> = fc
  .record({
    playerLapS: fc.integer({ min: 22, max: 24 }),
    leaderLapS: fc.integer({ min: 8, max: 9 }),
    leaderSlotMinusOne: fc.boolean(),
  })
  .map((partial) =>
    generateRace({
      lapLimited: true,
      raceLaps: 3,
      timedSeconds: 24,
      playerLapS: partial.playerLapS,
      leaderLapS: partial.leaderLapS,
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
      inheritP1AfterReturn: true,
      inheritP1OnReturn: false,
      leaderSlotMinusOne: partial.leaderSlotMinusOne,
    }),
  );
