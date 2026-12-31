import { describe, expect, it } from "vitest";
import {
  CHECKERED_FLAG,
  initialTrackerState,
  type LapsLeft,
  type LapTrackerState,
  lapsLeft,
  stepTracker,
  type TrackerFrame,
} from "./lap-tracker.js";

// Cars move at a constant 100 s lap. Progress is laps since the start line:
// 5.9 is lap 6 at 0.9. The player is car 0.

const frac = (progress: number): number => ((progress % 1) + 1) % 1;

interface Sample {
  t: number;
  player: number;
  /** Progress of the other cars, from car 1. Null is an empty slot. */
  others: (number | null)[];
  positions: number[];
  remainEx: number;
  extra?: Partial<TrackerFrame>;
}

function frameOf({
  t,
  player,
  others,
  positions,
  remainEx,
  extra,
}: Sample): TrackerFrame {
  return {
    SessionTime: t,
    Lap: Math.floor(player) + 1,
    LapDistPct: frac(player),
    FuelLevel: 100 - 3 * player,
    SessionNum: 2,
    SessionState: 4,
    SessionFlags: 0,
    SessionTimeRemain: 604800,
    SessionLapsRemainEx: remainEx,
    OnPitRoad: false,
    CarIdxLapDistPct: [
      frac(player),
      ...others.map((p) => (p === null ? -1 : frac(p))),
    ],
    CarIdxPosition: positions,
    ...extra,
  };
}

/** Steps a frame every 0.5 s and keeps `lapsLeft` by time. */
function drive(
  from: number,
  to: number,
  sampleAt: (t: number) => Sample | null,
  start: LapTrackerState = initialTrackerState({ playerCarIdx: 0 }),
): { state: LapTrackerState; at: (t: number) => LapsLeft } {
  let state = start;
  const results = new Map<number, LapsLeft>();
  for (let i = 0; from + i * 0.5 <= to; i += 1) {
    const t = from + i * 0.5;
    const sample = sampleAt(t);
    if (sample === null) {
      continue;
    }
    const frame = frameOf(sample);
    state = stepTracker(state, frame).state;
    results.set(t, lapsLeft(state, frame));
  }
  return {
    state,
    at: (t) => {
      const result = results.get(t);
      if (result === undefined) {
        throw new Error(`no frame at ${t}`);
      }
      return result;
    },
  };
}

const laps = (result: LapsLeft): number =>
  result.status === "ok" ? result.lapsRemaining : Number.NaN;

describe("a player who inherits P1 just after their own crossing", () => {
  it("still has the lap to drive when the leader took the flag in between", () => {
    // The player crosses at 300 s, car 1 at 301 s, which brings the flag.
    // P1 passes to the player at 303 s, 3 s after their crossing. The lap
    // that ends at 400 s is still to be driven.
    const { state, at } = drive(5, 401, (t) => ({
      t,
      player: t / 100,
      others: [t / 100 - 0.01],
      positions: t < 303 ? [2, 1] : [1, 2],
      remainEx: Math.max(0, 3 - Math.floor((t - 1) / 100)),
      extra: { SessionFlags: t >= 301 ? CHECKERED_FLAG : 0 },
    }));
    expect(laps(at(302))).toBe(1);
    expect(laps(at(303))).toBe(1);
    expect(laps(at(310))).toBe(1);
    expect(laps(at(399))).toBe(1);
    // That crossing ends it.
    expect(laps(at(401))).toBe(0);
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
  });
});
