/**
 * Synthetic multi-car races for the rivals suite (EVA-19).
 *
 * Every car follows a piecewise-linear trajectory in absolute race position
 * (laps completed + lap distance) against `SessionTime`: constant speed
 * within a lap, lap time `base + deg * stintLap` (stint lap 0 is the lap
 * ending at the first crossing after the tyres went on), and an optional
 * pit lane driven at constant speed. Truth (positions, crossing times, gaps, pit
 * loss) comes from those knots, never from the code under test.
 *
 * Pit entry and exit are snapped to frame times, so the frame that first
 * shows a car on pit road is exactly the entry.
 */

import {
  MARKERS_PER_LAP,
  type RivalCarInfo,
  type RivalFrame,
} from "./rivals.js";

const EPS = 1e-9;

export interface GenPit {
  /** Absolute position where the car turns into the pit lane. Snapped to a frame. */
  entryAbs: number;
  /** Seconds in the pit lane; rounded to whole frames. */
  laneTimeS: number;
  /** Lap fraction the pit lane covers. */
  laneSpan: number;
}

export interface GenCar {
  carIdx: number;
  carNumber: string;
  carClass: string;
  /** Absolute position at the first frame. At least 0. */
  startPos: number;
  baseLapS: number;
  degSPerLap?: number;
  /** Seconds added to the lap that ends at each crossing, by crossing number. */
  extraS?: (crossing: number) => number;
  /**
   * Where the tyres at the start went on. Defaults to 0 (race start). The
   * lap that ends at the first crossing after it is stint lap 0.
   */
  stintStartAbs?: number;
  pits?: GenPit[];
  /**
   * With `positionsAtLine`: when the car crossed the line before the first
   * frame. Defaults to that crossing at the car's own pace. A value later
   * than another car's, on the same lap, says this car passed it mid-lap.
   */
  priorCrossingS?: number;
}

export interface GenSpec {
  cars: GenCar[];
  hz: number;
  durationS: number;
  t0?: number;
  sessionNum?: number;
  /** Send `CarIdxLapCompleted`. */
  withLapCompleted: boolean;
  /**
   * `CarIdxPosition` as standings at the line: by laps completed, then by
   * when each car completed its last lap. It changes only when a car
   * crosses the line, so a pass mid-lap shows only once the passing car
   * crosses. Default: by race position on every frame.
   */
  positionsAtLine?: boolean;
  /**
   * Frames strictly inside each window are not sent: holes in the data.
   * The physics (and so the truth) carries on through them.
   */
  holes?: { fromS: number; toS: number }[];
}

interface Trajectory {
  car: GenCar;
  xs: number[];
  ts: number[];
  /** Pit-lane intervals in session time, [entry, exit). */
  pitTimes: { inS: number; outS: number; inAbs: number; outAbs: number }[];
  /** When the car crossed the line before the first frame. */
  priorCrossingS: number;
}

export interface GeneratedRivalRace {
  frames: RivalFrame[];
  times: number[];
  cars: GenCar[];
  /** Session info as the server would build it, keyed by CarIdx. */
  info: Map<number, RivalCarInfo>;
  /** Absolute position of a car at a session time. */
  posAt(carIdx: number, t: number): number;
  /** Session time at which a car reaches an absolute position. */
  timeAt(carIdx: number, x: number): number;
  pitTimes(carIdx: number): Trajectory["pitTimes"];
}

function frameTime(t0: number, hz: number, i: number): number {
  return t0 + i / hz;
}

function build(car: GenCar, spec: GenSpec): Trajectory {
  const t0 = spec.t0 ?? 100;
  const tEnd = t0 + spec.durationS + 5;
  const deg = car.degSPerLap ?? 0;
  let stintStart = car.stintStartAbs ?? 0;
  // The lap ending at the first crossing after the tyres went on is stint
  // lap 0 (the core's convention): an out lap, or lap 1 from the grid.
  const lapTime = (crossing: number) =>
    car.baseLapS +
    deg * (crossing - (Math.floor(stintStart + EPS) + 1)) +
    (car.extraS?.(crossing) ?? 0);
  const pits = [...(car.pits ?? [])].sort((a, b) => a.entryAbs - b.entryAbs);
  const xs = [car.startPos];
  const ts = [t0];
  const startLap = Math.floor(car.startPos + EPS);
  const priorCrossingS =
    car.priorCrossingS ??
    t0 - (car.startPos - startLap) * lapTime(startLap + 1);
  const pitTimes: Trajectory["pitTimes"] = [];
  let x = car.startPos;
  let t = t0;
  while (t < tEnd) {
    const boundary = Math.floor(x + EPS) + 1;
    const pit = pits[0];
    if (pit !== undefined && pit.entryAbs <= boundary) {
      pits.shift();
      const lt = lapTime(boundary);
      const nominal = t + (pit.entryAbs - x) * lt;
      const frame = Math.round((nominal - t0) * spec.hz);
      const inS = frameTime(t0, spec.hz, frame);
      const inAbs = x + (inS - t) / lt;
      if (!(inAbs > x && inAbs < boundary)) {
        throw new Error("pit entry snapped out of its lap; move entryAbs");
      }
      const laneFrames = Math.round(pit.laneTimeS * spec.hz);
      const outS = frameTime(t0, spec.hz, frame + laneFrames);
      const outAbs = inAbs + pit.laneSpan;
      xs.push(inAbs, outAbs);
      ts.push(inS, outS);
      pitTimes.push({ inS, outS, inAbs, outAbs });
      x = outAbs;
      t = outS;
      stintStart = outAbs;
      continue;
    }
    t += (boundary - x) * lapTime(boundary);
    x = boundary;
    xs.push(x);
    ts.push(t);
  }
  return { car, xs, ts, pitTimes, priorCrossingS };
}

function interpolate(
  from: readonly number[],
  to: readonly number[],
  value: number,
): number {
  let lo = 0;
  let hi = from.length - 1;
  if (value <= (from[0] ?? 0)) {
    return to[0] ?? 0;
  }
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((from[mid] ?? 0) <= value) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const f0 = from[lo] ?? 0;
  const f1 = from[hi] ?? 0;
  const v0 = to[lo] ?? 0;
  const v1 = to[hi] ?? 0;
  if (value === f0) {
    return v0;
  }
  return v0 + ((value - f0) / (f1 - f0)) * (v1 - v0);
}

export function generateRivalRace(spec: GenSpec): GeneratedRivalRace {
  const t0 = spec.t0 ?? 100;
  const trajectories = new Map<number, Trajectory>();
  for (const car of spec.cars) {
    trajectories.set(car.carIdx, build(car, spec));
  }
  const get = (carIdx: number): Trajectory => {
    const trajectory = trajectories.get(carIdx);
    if (trajectory === undefined) {
      throw new Error(`no car ${carIdx}`);
    }
    return trajectory;
  };
  const posAt = (carIdx: number, t: number) => {
    const { ts, xs } = get(carIdx);
    return interpolate(ts, xs, t);
  };
  const timeAt = (carIdx: number, x: number) => {
    const { ts, xs } = get(carIdx);
    return interpolate(xs, ts, x);
  };
  const slots = Math.max(...spec.cars.map((car) => car.carIdx)) + 1;
  const frames: RivalFrame[] = [];
  const times: number[] = [];
  const count = Math.floor(spec.durationS * spec.hz);
  for (let i = 0; i <= count; i += 1) {
    const t = frameTime(t0, spec.hz, i);
    if ((spec.holes ?? []).some((hole) => t > hole.fromS && t < hole.toS)) {
      continue;
    }
    const dist = Array.from({ length: slots }, () => -1);
    const position = Array.from({ length: slots }, () => 0);
    const onPit = Array.from({ length: slots }, () => false);
    const lastLap = Array.from({ length: slots }, () => -1);
    const completed = Array.from({ length: slots }, () => -1);
    const order: { idx: number; x: number }[] = [];
    for (const car of spec.cars) {
      const x = posAt(car.carIdx, t);
      const laps = Math.floor(x);
      dist[car.carIdx] = x - laps;
      completed[car.carIdx] = laps;
      onPit[car.carIdx] = get(car.carIdx).pitTimes.some(
        (pit) => t >= pit.inS && t < pit.outS,
      );
      if (laps - 1 >= Math.ceil(car.startPos)) {
        lastLap[car.carIdx] =
          timeAt(car.carIdx, laps) - timeAt(car.carIdx, laps - 1);
      }
      order.push({ idx: car.carIdx, x });
    }
    if (spec.positionsAtLine === true) {
      // Standings at the line: laps completed, then who completed it first.
      const atLine = order.map(({ idx, x }) => {
        const trajectory = get(idx);
        const laps = Math.floor(x);
        const crossedS =
          laps > Math.floor(trajectory.car.startPos)
            ? timeAt(idx, laps)
            : trajectory.priorCrossingS;
        return { idx, laps, crossedS };
      });
      atLine.sort(
        (a, b) => b.laps - a.laps || a.crossedS - b.crossedS || a.idx - b.idx,
      );
      atLine.forEach((entry, rank) => {
        position[entry.idx] = rank + 1;
      });
    } else {
      order.sort((a, b) => b.x - a.x || a.idx - b.idx);
      order.forEach((entry, rank) => {
        position[entry.idx] = rank + 1;
      });
    }
    frames.push({
      SessionTime: t,
      SessionNum: spec.sessionNum ?? 2,
      SessionState: 4,
      SessionFlags: 0,
      CarIdxLapDistPct: dist,
      CarIdxPosition: position,
      CarIdxOnPitRoad: onPit,
      ...(spec.withLapCompleted ? { CarIdxLapCompleted: completed } : {}),
    });
    times.push(t);
  }
  const info = new Map<number, RivalCarInfo>();
  for (const car of spec.cars) {
    info.set(car.carIdx, { carNumber: car.carNumber, carClass: car.carClass });
  }
  return {
    frames,
    times,
    cars: spec.cars,
    info,
    posAt,
    timeAt,
    pitTimes: (carIdx) => get(carIdx).pitTimes,
  };
}

/**
 * Timing-loop gap from the physics: the latest marker the car behind has
 * passed at `t`, and when each car reached it.
 */
export function truthGapS(
  race: GeneratedRivalRace,
  behindIdx: number,
  aheadIdx: number,
  t: number,
): number {
  const k = Math.floor(race.posAt(behindIdx, t) * MARKERS_PER_LAP + EPS);
  const x = k / MARKERS_PER_LAP;
  return race.timeAt(behindIdx, x) - race.timeAt(aheadIdx, x);
}
