import { describe, expect, it } from "vitest";
import {
  CHECKERED_FLAG,
  initialTrackerState,
  knownFuelPerLap,
  type LapsLeft,
  type LapsLeftOptions,
  type LapTrackerState,
  lapsLeft,
  noteDriverChange,
  plannedFuelPerLap,
  stepTracker,
  stintFuelPerLap,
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
  options?: LapsLeftOptions,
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
    results.set(t, lapsLeft(state, frame, options));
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

describe("a lap-limited race with the leader ahead", () => {
  const RACE = 20;
  /** The player follows `gap` laps behind car 1, who leads. */
  const follow =
    (gap: number) =>
    (t: number): Sample => ({
      t,
      player: t / 100 - gap,
      others: [t / 100],
      positions: [2, 1],
      remainEx: RACE - Math.floor(t / 100),
    });

  it("keeps the lap the player has not finished when the leader starts the next", () => {
    const { at } = drive(300, 620, follow(0.1));
    // Leader at 5.95, player at 5.85: 20 - 5 = 15 laps, the lap in progress
    // included, for both.
    expect(at(595)).toEqual({
      status: "ok",
      kind: "laps",
      lapsRemaining: 15,
      distance: { kind: "laps", lapsRemaining: 15 },
    });
    // Leader at 6.05, player at 5.95. The count says 14; the player still
    // has laps 6 to 20, which are 15.
    expect(at(605)).toEqual({
      status: "ok",
      kind: "laps",
      lapsRemaining: 15,
      distance: { kind: "laps", lapsRemaining: 15 },
      assumptions: ["player_still_on_leaders_last_lap"],
    });
    // Both across: laps 7 to 20 are 14.
    expect(at(610)).toMatchObject({ lapsRemaining: 14 });
    expect(at(610)).not.toHaveProperty("assumptions");
  });

  it("adds no lap outside a race, where position 1 is only the best lap", () => {
    // Car 1 is at 6.05 and the player at 5.95: the count of 14 stands.
    const countAt605 = (options?: LapsLeftOptions) =>
      drive(300, 620, follow(0.1), undefined, options).at(605);
    expect(countAt605({ isRace: false })).toEqual({
      status: "ok",
      kind: "laps",
      lapsRemaining: 14,
      distance: { kind: "laps", lapsRemaining: 14 },
    });
    expect(laps(countAt605({ isRace: true }))).toBe(15);
    expect(laps(countAt605({}))).toBe(15);
  });

  it("holds from the first frame, before any crossing was seen", () => {
    const { at } = drive(605, 606, follow(0.1));
    expect(laps(at(605))).toBe(15);
  });

  it("holds before the player's first crossing of the start line", () => {
    // Off the grid the leader crosses at 100 s and the player 1 s later. The
    // player at -0.005 still has the run to the line and 20 laps.
    const { at } = drive(95, 110, (t) => ({
      t,
      player: (t - 101) / 100,
      others: [(t - 100) / 100],
      positions: [2, 1],
      remainEx: RACE,
      extra: { Lap: t < 101 ? 0 : 1 },
    }));
    expect(laps(at(100.5))).toBe(21);
    expect(laps(at(102))).toBe(20);
  });

  it("adds one lap, not one per lap down, for a lapped player", () => {
    // 2.3 laps down. At 605 s the leader is at 6.05 and finishes at 2000 s.
    // The player is at 3.75, crosses at 630, 730 ... 1930 and 2030 s: the
    // first at or after 2000 s is the 15th. The count says 14.
    const { at } = drive(300, 640, follow(2.3));
    expect(laps(at(605))).toBe(15);
    // Across at 630 s: 14 crossings are left, 730 to 2030 s.
    expect(laps(at(631))).toBe(14);
  });

  it("adds nothing for the leader, or for a car the leader has just passed", () => {
    // The player leads until the other car goes by at 550 s, at 5.5. They
    // are on the same lap, though the other car crossed the line later.
    const pass = (t: number): Sample => ({
      t,
      player: 5.5 + (t - 550) / 100,
      others: [5.5 + (t - 550) / 90],
      positions: t < 550 ? [1, 2] : [2, 1],
      remainEx: 15,
    });
    const { at } = drive(480, 590, pass);
    expect(laps(at(545))).toBe(15);
    expect(laps(at(560))).toBe(15);
    expect(laps(at(590))).toBe(15);
  });

  it("adds nothing when the player passed a leader whose position has not updated", () => {
    // The player goes by at 5.5 and stays P2 on paper until the line.
    const { at } = drive(480, 590, (t) => ({
      t,
      player: 5.5 + (t - 550) / 90,
      others: [5.5 + (t - 550) / 100],
      positions: [2, 1],
      remainEx: 15,
    }));
    expect(laps(at(570))).toBe(15);
  });

  it("keeps the lap when the leader drops out before the player crosses", () => {
    // Car 1 crosses at 600 s and leaves the race at 603 s. The player leads
    // at 5.93 and still has laps 6 to 20. The count stays at 14.
    const retire =
      (count: (t: number) => number) =>
      (t: number): Sample => ({
        t,
        player: t / 100 - 0.1,
        others: [t < 603 ? t / 100 : null],
        positions: t < 603 ? [2, 1] : [1, 2],
        remainEx: count(t),
      });
    const kept = drive(
      300,
      620,
      retire((t) => RACE - Math.floor(t / 100)),
    );
    expect(laps(kept.at(605))).toBe(15);
    expect(laps(kept.at(610))).toBe(14);
    // When the count goes back up for the new leader, it has the lap again.
    const raised = drive(
      300,
      620,
      retire((t) => (t < 600 || (t >= 603 && t < 610) ? 15 : 14)),
    );
    expect(laps(raised.at(602))).toBe(15);
    expect(laps(raised.at(605))).toBe(15);
    expect(laps(raised.at(610))).toBe(14);
  });

  it("keeps the lap when a third car inherits the lead before the player crosses", () => {
    // Car 1 crosses at 600 s and leaves at 603 s. Car 2, 5 s ahead of the
    // player, leads without having crossed. The count stays at 14.
    const { at } = drive(300, 620, (t) => ({
      t,
      player: t / 100 - 0.1,
      others: [t < 603 ? t / 100 : null, t / 100 - 0.05],
      positions: t < 603 ? [3, 1, 2] : [2, 3, 1],
      remainEx: RACE - Math.floor(t / 100),
    }));
    expect(laps(at(604))).toBe(15);
    expect(laps(at(607))).toBe(15);
    expect(laps(at(611))).toBe(14);
  });

  it("goes by the count itself while the leader's slot is empty", () => {
    const { at } = drive(300, 620, (t) => ({
      ...follow(0.1)(t),
      others: [t >= 590 ? null : t / 100],
    }));
    expect(laps(at(595))).toBe(15);
    expect(laps(at(605))).toBe(15);
    expect(laps(at(611))).toBe(14);
  });

  it("holds across a gap in the data", () => {
    // No frames from 595 to 604 s: the leader's crossing was not seen.
    const before = drive(300, 640, (t) =>
      t > 595 && t < 604 ? null : follow(0.1)(t),
    );
    expect(laps(before.at(604))).toBe(15);
    expect(laps(before.at(611))).toBe(14);
    // No frames from 602 to 615 s: both have crossed when they return.
    const across = drive(300, 640, (t) =>
      t > 602 && t < 615 ? null : follow(0.1)(t),
    );
    expect(laps(across.at(602))).toBe(15);
    expect(laps(across.at(615))).toBe(14);
  });

  it("leaves one lap once the leader has the flag, and none after the player's", () => {
    const { at } = drive(1700, 2015, (t) => ({
      ...follow(0.1)(t),
      extra: { SessionFlags: t >= 2000 ? CHECKERED_FLAG : 0 },
    }));
    // Leader on the last lap at 19.05, player at 18.95: 1.05 laps to go.
    expect(laps(at(1905))).toBe(2);
    expect(laps(at(1950))).toBe(1);
    expect(at(2005)).toMatchObject({ kind: "checkered", lapsRemaining: 1 });
    expect(at(2012)).toMatchObject({ kind: "checkered", lapsRemaining: 0 });
  });

  it("never plans fewer laps than the player drives, over many gaps and paces", () => {
    for (let gap = 0.01; gap < 3; gap += 0.23) {
      for (const lapS of [100, 101.3, 107]) {
        const playerAt = (t: number): number => (t - 100 * gap) / lapS;
        const { at } = drive(300, 1999, (t) => ({
          ...follow(gap)(t),
          player: playerAt(t),
        }));
        // The player finishes at the first crossing at or after 2000 s.
        const finalLap = Math.ceil(playerAt(2000) - 1e-9);
        for (let t = 300; t < 2000; t += 7.5) {
          const planned = laps(at(t));
          const driven = finalLap - Math.floor(playerAt(t) + 1e-9);
          expect(planned, `gap ${gap}, t ${t}`).toBeGreaterThanOrEqual(driven);
          expect(planned).toBeLessThanOrEqual(RACE - Math.floor(t / 100) + 1);
        }
      }
    }
  });
});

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

describe("fuel per lap to plan on", () => {
  interface FuelLap {
    liters: number;
    pit?: boolean;
  }
  /** One 100 s lap per entry, from the line, sampled every 1 s. */
  function lapsOf(
    entries: FuelLap[],
    start = initialTrackerState({ playerCarIdx: 0 }),
    firstLap = 0,
  ): LapTrackerState {
    let state = start;
    let fuel = 100;
    entries.forEach(({ liters, pit = false }, index) => {
      for (let i = 0; i < 100; i += 1) {
        const lap = firstLap + index;
        state = stepTracker(
          state,
          frameOf({
            t: lap * 100 + i,
            player: lap + i / 100,
            others: [lap + i / 100 + 0.5],
            positions: [2, 1],
            remainEx: 30,
            extra: {
              FuelLevel: fuel - (liters * i) / 100,
              OnPitRoad: pit && i >= 90,
            },
          }),
        ).state;
      }
      fuel -= liters;
    });
    return state;
  }
  const green = (...liters: number[]): FuelLap[] => [
    { liters: 1 },
    ...liters.map((value) => ({ liters: value })),
    { liters: 1 },
  ];

  it("uses the last five green laps when they burn more than the stint", () => {
    // Median of 2 2 2 2 2 2.5 2.5 2.5 is 2; of the last five, 2.5. One hard
    // lap fewer and it is still 2.
    const two = lapsOf(green(2, 2, 2, 2, 2, 2.5, 2.5));
    expect(plannedFuelPerLap(two)?.liters).toBeCloseTo(2, 9);
    const state = lapsOf(green(2, 2, 2, 2, 2, 2.5, 2.5, 2.5));
    expect(stintFuelPerLap(state)?.liters).toBeCloseTo(2, 9);
    expect(plannedFuelPerLap(state)?.liters).toBeCloseTo(2.5, 9);
    expect(plannedFuelPerLap(state)?.basis).toBe("recent");
    expect(plannedFuelPerLap(state)?.laps).toBe(8);
  });

  it("never goes below the stint median, and two odd laps do not move it", () => {
    const saving = lapsOf(green(2.5, 2.5, 2.5, 2.5, 2, 2, 2));
    expect(plannedFuelPerLap(saving)).toEqual(stintFuelPerLap(saving));
    const odd = lapsOf(green(2.5, 2.5, 2.5, 2.5, 4, 4));
    expect(plannedFuelPerLap(odd)?.liters).toBeCloseTo(2.5, 9);
  });

  const stop: FuelLap[] = [
    { liters: 1 },
    { liters: 2 },
    { liters: 2 },
    { liters: 1, pit: true },
    // The out lap, then the first metres of a green one.
    { liters: 1 },
    { liters: 3 },
  ];

  it("knows the last stint's figure until this stint has two green laps", () => {
    const outLap = lapsOf(stop);
    expect(stintFuelPerLap(outLap)).toBeNull();
    expect(knownFuelPerLap(outLap)?.source).toBe("last_stint");
    expect(knownFuelPerLap(outLap)?.litersPerLap).toBeCloseTo(2, 9);
    // One 3 L lap done: still the last stint's.
    const one = lapsOf([...stop, { liters: 3 }]);
    expect(stintFuelPerLap(one)?.laps).toBe(1);
    expect(knownFuelPerLap(one)?.litersPerLap).toBeCloseTo(2, 9);
    const two = lapsOf([...stop, { liters: 3 }, { liters: 3 }]);
    expect(knownFuelPerLap(two)?.source).toBe("this_stint");
    expect(knownFuelPerLap(two)?.litersPerLap).toBeCloseTo(3, 9);
  });

  it("forgets the last stint on a session change and a driver change", () => {
    const outLap = lapsOf(stop);
    expect(knownFuelPerLap(noteDriverChange(outLap).state)).toBeNull();
    const next = stepTracker(
      outLap,
      frameOf({
        t: 0,
        player: 0.1,
        others: [0.2],
        positions: [2, 1],
        remainEx: 30,
        extra: { SessionNum: 3 },
      }),
    ).state;
    expect(knownFuelPerLap(next)).toBeNull();
  });

  it("does not carry one driver's stint to the next after a swap in the pits", () => {
    const inPit = lapsOf(stop.slice(0, 4));
    expect(inPit.stint).toBeNull();
    // Pit road itself still plans on the stint that just ended.
    const swapped = noteDriverChange(inPit).state;
    expect(plannedFuelPerLap(swapped)?.liters).toBeCloseTo(2, 9);
    const after = lapsOf(stop.slice(4), swapped, 4);
    expect(knownFuelPerLap(after)).toBeNull();
    expect(
      knownFuelPerLap(lapsOf(stop.slice(4), inPit, 4))?.litersPerLap,
    ).toBeCloseTo(2, 9);
  });
});
