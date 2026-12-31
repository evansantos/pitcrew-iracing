import { describe, expect, it } from "vitest";
import { planFuel } from "./fuel-strategy.js";
import {
  CAUTION_FLAGS,
  CHECKERED_FLAG,
  fuelUseRate,
  initialTrackerState,
  type LapCompletedEvent,
  type LapTrackerOptions,
  lapsLeft,
  median,
  noteDriverChange,
  playerLapTimeS,
  type RefuelEvent,
  SESSION_STATE,
  type StintEndedEvent,
  type StintStartedEvent,
  stepTracker,
  stintFuelPerLap,
  TRACK_SURFACE,
  type TrackerEvent,
  type TrackerFrame,
  trackLaps,
  UNLIMITED_TIME_S,
} from "./lap-tracker.js";

// Synthetic frames only: there is no real GT3 capture yet. Every expected
// number is worked out by hand in the comment above it. The builder moves
// lap distance and fuel linearly inside each lap, and lap times are whole
// multiples of the sample period, so a sample lands exactly on every line
// and the interpolated lap time and fuel at the line are exact.

const HZ = 10;
/** Green flag plus the start-go light bit, which makes the int32 negative. */
const GREEN_FLAGS = 0x0004 | 0x80000000 | 0;

type At = (frac: number) => Partial<TrackerFrame>;
type Extra = (sample: number) => Partial<TrackerFrame>;

class Drive {
  readonly frames: TrackerFrame[] = [];
  private sample = 0;
  private lap: number;
  private frac: number;
  private fuel: number;

  constructor(
    start: { lap: number; dist: number; fuel: number; at?: At },
    private readonly extra: Extra = () => ({}),
    private readonly noise: (sample: number) => number = () => 0,
  ) {
    this.lap = start.lap;
    this.frac = start.dist;
    this.fuel = start.fuel;
    this.emit(start.at?.(this.frac) ?? {});
  }

  private emit(fields: Partial<TrackerFrame>): void {
    const timeS = this.sample / HZ;
    this.frames.push({
      SessionTime: timeS,
      Lap: this.lap,
      LapDistPct: this.frac,
      FuelLevel: this.fuel + this.noise(this.sample),
      SessionNum: 2,
      SessionFlags: GREEN_FLAGS,
      SessionTimeRemain: 3600 - timeS,
      SessionLapsRemainEx: 32767,
      OnPitRoad: false,
      PlayerCarInPitStall: false,
      PlayerTrackSurface: TRACK_SURFACE.ON_TRACK,
      ...this.extra(this.sample),
      ...fields,
    });
  }

  /** Move to `toFrac` (1 is the line) at a pace of `lapTimeS` and `lapFuelL` per lap. */
  drive(toFrac: number, lapTimeS: number, lapFuelL: number, at?: At): this {
    const perLap = Math.round(lapTimeS * HZ);
    const steps = Math.round((toFrac - this.frac) * perLap);
    const frac0 = this.frac;
    const fuel0 = this.fuel;
    for (let j = 1; j <= steps; j += 1) {
      this.sample += 1;
      const frac = j === steps ? toFrac : frac0 + j / perLap;
      this.fuel = fuel0 - (lapFuelL * j) / perLap;
      const fields = at?.(frac) ?? {};
      if (frac >= 1) {
        this.lap += 1;
        this.frac = 0;
      } else {
        this.frac = frac;
      }
      this.emit(fields);
    }
    return this;
  }

  lap_(lapTimeS: number, lapFuelL: number, at?: At): this {
    return this.drive(1, lapTimeS, lapFuelL, at);
  }

  /** Stand still for `seconds`, adding `addL` liters evenly. */
  stop(seconds: number, addL: number, at?: At): this {
    const steps = Math.round(seconds * HZ);
    const fuel0 = this.fuel;
    for (let j = 1; j <= steps; j += 1) {
      this.sample += 1;
      this.fuel = fuel0 + (addL * j) / steps;
      this.emit(at?.(this.frac) ?? {});
    }
    return this;
  }

  /** The next sample's fuel level is this many liters higher (a reset). */
  jumpFuel(liters: number): this {
    this.fuel += liters;
    return this;
  }

  /** The next sample is at this lap distance (a reset or tow). */
  teleport(dist: number): this {
    this.frac = dist;
    return this;
  }
}

function laps(events: readonly TrackerEvent[]): LapCompletedEvent[] {
  return events.filter(
    (event): event is LapCompletedEvent => event.type === "lap_completed",
  );
}

function ofType<T extends TrackerEvent["type"]>(
  events: readonly TrackerEvent[],
  type: T,
): (TrackerEvent & { type: T })[] {
  return events.filter(
    (event): event is TrackerEvent & { type: T } => event.type === type,
  );
}

function summary(lap: LapCompletedEvent): unknown {
  return {
    lap: lap.lap,
    classification: lap.classification,
    reasons: lap.reasons,
  };
}

const PLAYER = 0;

describe("five-lap green stint at 2.4 L/lap", () => {
  // Join at half distance of lap 1 with 60 L. Laps 1..7 take 90 s and 2.4 L.
  // Lap 1 is only half seen: 60 - 1.2 = 58.8 L at its finish line.
  // Laps 2..6 are green: 58.8 -> 46.8 L, 12 L over 5 laps, 2.4 L/lap by hand.
  // The drive stops 0.1 into lap 7, so lap 7 never finishes.
  const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
  drive.lap_(90, 2.4);
  for (let i = 0; i < 5; i += 1) {
    drive.lap_(90, 2.4);
  }
  drive.drive(0.1, 90, 2.4);
  const { state, events } = trackLaps(drive.frames);

  it("emits one lap event per line crossing, the first excluded as joined mid-lap", () => {
    expect(laps(events).map(summary)).toEqual([
      { lap: 1, classification: "excluded", reasons: ["joined_mid_lap"] },
      { lap: 2, classification: "green", reasons: [] },
      { lap: 3, classification: "green", reasons: [] },
      { lap: 4, classification: "green", reasons: [] },
      { lap: 5, classification: "green", reasons: [] },
      { lap: 6, classification: "green", reasons: [] },
    ]);
    const first = laps(events)[0];
    expect(first?.lapTimeS).toBeNull();
    expect(first?.fuelUsedLiters).toBeNull();
    for (const lap of laps(events).slice(1)) {
      expect(lap.lapTimeS).toBeCloseTo(90, 9);
      expect(lap.fuelUsedLiters).toBeCloseTo(2.4, 9);
      expect(lap.stint).toBe(1);
    }
    // Line crossings at 45 s (end of half lap 1), then every 90 s.
    expect(laps(events).map((lap) => lap.sessionTimeS)).toEqual(
      [45, 135, 225, 315, 405, 495].map((t) => expect.closeTo(t, 9)),
    );
  });

  it("starts stint 1 once and gives the planner median 2.4 over 5 laps", () => {
    expect(ofType(events, "stint_started")).toEqual([
      {
        type: "stint_started",
        stint: 1,
        cause: "session_start",
        sessionTimeS: 0,
        lap: 1,
      },
    ]);
    const sample = stintFuelPerLap(state);
    expect(sample?.liters).toBeCloseTo(2.4, 9);
    expect(sample?.laps).toBe(5);
    expect(sample?.lastSampleLap).toBe(6);
    // Within 2% of the manual (58.8 - 46.8) / 5.
    expect(
      Math.abs((sample?.liters ?? 0) - (58.8 - 46.8) / 5) / 2.4,
    ).toBeLessThan(0.02);
    expect(playerLapTimeS(state)).toBeCloseTo(90, 9);
  });

  it("current fuel is the live FuelLevel, and it plans in liters with no density", () => {
    const last = drive.frames[drive.frames.length - 1];
    expect(state.fuelLiters).toBe(last?.FuelLevel);
    // Last sample is 0.1 into lap 7: 46.8 - 0.24 = 46.56 L.
    expect(state.fuelLiters).toBeCloseTo(46.56, 9);
    const plan = planFuel({
      currentLap: 7,
      player: { lapTimeS: playerLapTimeS(state), lapFraction: 0.1 },
      fuelLiters: state.fuelLiters ?? 0,
      tankLiters: 100,
      fuelPerLap: stintFuelPerLap(state),
      distance: { kind: "laps", lapsRemaining: 10 },
    });
    // 10 laps left with 0.1 done: 9.9 * 2.4 = 23.76 L to finish, no stop.
    expect(plan.status).toBe("ok");
    if (plan.status === "ok") {
      expect(plan.fuelToFinishLiters).toBeCloseTo(23.76, 9);
      expect(plan.stops).toEqual([]);
    }
  });
});

describe("a stint with one pit stop and refuel", () => {
  // Join at 0.5 of lap 1 with 60 L.
  // Lap 1 (half), 2, 3, 4: 90 s, 2.5 L. Line of lap 5 at 60 - 1.25 - 7.5 = 51.25 L.
  // Lap 5 is the in-lap: pit road from 0.9, 100 s, 2.5 L, 48.75 L at the line.
  // The box is at the line: 20 s standing, +30 L, to 78.75 L.
  // Lap 6 is the out-lap: pit road until 0.1, 100 s, 2.3 L, 76.45 L at its line.
  // Laps 7, 8, 9: 90 s, 2.2, 2.3, 2.2 L. Stint 2 median 2.2 by hand.
  const inLap: At = (frac) => (frac >= 0.9 ? { OnPitRoad: true } : {});
  const outLap: At = (frac) => (frac < 0.1 ? { OnPitRoad: true } : {});
  const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
  drive.lap_(90, 2.5).lap_(90, 2.5).lap_(90, 2.5).lap_(90, 2.5);
  drive.lap_(100, 2.5, inLap);
  const atBoxEnd = () => drive.frames.length;
  drive.stop(20, 30, () => ({ OnPitRoad: true, PlayerCarInPitStall: true }));
  const boxFrames = atBoxEnd();
  drive.lap_(100, 2.3, outLap);
  drive.lap_(90, 2.2).lap_(90, 2.3).lap_(90, 2.2).drive(0.1, 90, 2.2);
  const { state, events } = trackLaps(drive.frames, {
    playerCarIdx: PLAYER,
  });

  it("excludes the in-lap and out-lap with their reasons", () => {
    expect(laps(events).map(summary)).toEqual([
      { lap: 1, classification: "excluded", reasons: ["joined_mid_lap"] },
      { lap: 2, classification: "green", reasons: [] },
      { lap: 3, classification: "green", reasons: [] },
      { lap: 4, classification: "green", reasons: [] },
      { lap: 5, classification: "excluded", reasons: ["in_lap", "pit"] },
      // Starts on pit road at the line, takes fuel in the box, leaves at 0.1.
      {
        lap: 6,
        classification: "excluded",
        reasons: ["pit", "refuel", "out_lap"],
      },
      { lap: 7, classification: "green", reasons: [] },
      { lap: 8, classification: "green", reasons: [] },
      { lap: 9, classification: "green", reasons: [] },
    ]);
    const lap5 = laps(events)[4];
    expect(lap5?.stint).toBeNull();
    expect(lap5?.lapTimeS).toBeCloseTo(100, 9);
    expect(lap5?.fuelUsedLiters).toBeCloseTo(2.5, 9);
    // Lap 6 includes the 20 s stop: 120 s, and it gained 48.75 - 76.45 = -27.7 L.
    const lap6 = laps(events)[5];
    expect(lap6?.lapTimeS).toBeCloseTo(120, 9);
    expect(lap6?.fuelUsedLiters).toBeCloseTo(-27.7, 9);
    expect(lap6?.stint).toBe(2);
  });

  it("emits pit entry, stint end, refuel, pit exit and the new stint in order", () => {
    const kinds = events
      .filter((event) => event.type !== "lap_completed")
      .map((event) => event.type);
    expect(kinds).toEqual([
      "stint_started",
      "pit_entry",
      "stint_ended",
      // The level stops rising at 435 s; 1 s later, still on pit road.
      "refuel",
      "pit_exit",
      "stint_started",
    ]);
    const ended = ofType(events, "stint_ended")[0] as StintEndedEvent;
    expect(ended.stint).toBe(1);
    expect(ended.cause).toBe("pit_entry");
    expect(ended.greenLaps).toBe(3);
    expect(ended.fuelPerLap?.liters).toBeCloseTo(2.5, 9);
    expect(ended.fuelPerLap?.lastSampleLap).toBe(4);
    // Pit road from 0.9 of lap 5: line of lap 5 at 45 + 3 * 90 = 315 s, plus 90 s.
    expect(ofType(events, "pit_entry")[0]?.sessionTimeS).toBeCloseTo(405, 9);
    // The box: line at 415 s, standing until 435 s. Exit at 0.1: 445 s.
    expect(ofType(events, "pit_exit")[0]?.sessionTimeS).toBeCloseTo(445, 9);
    const started = ofType(events, "stint_started")[1] as StintStartedEvent;
    expect(started).toMatchObject({ stint: 2, cause: "pit_exit", lap: 6 });
    // Refuel from 48.75 L to 78.75 L, ending at the last box sample, 435 s.
    const refuel = ofType(events, "refuel")[0] as RefuelEvent;
    expect(refuel.fromLiters).toBeCloseTo(48.75, 9);
    expect(refuel.toLiters).toBeCloseTo(78.75, 9);
    expect(refuel.startSessionTimeS).toBeCloseTo(415, 9);
    expect(refuel.endSessionTimeS).toBeCloseTo(435, 9);
    expect(refuel.onPitRoad).toBe(true);
  });

  it("keeps the last stint's median in the box, then resets for the new stint", () => {
    const inBox = trackLaps(drive.frames.slice(0, boxFrames), {
      playerCarIdx: PLAYER,
    }).state;
    expect(inBox.stint).toBeNull();
    expect(stintFuelPerLap(inBox)?.liters).toBeCloseTo(2.5, 9);
    // Just after pit exit, the new stint has no green lap yet.
    const afterExit = trackLaps(drive.frames.slice(0, boxFrames + 101), {
      playerCarIdx: PLAYER,
    }).state;
    expect(afterExit.stint).toBe(2);
    expect(stintFuelPerLap(afterExit)).toBeNull();
    // Stint 2: 2.2, 2.3, 2.2 sorted is 2.2, 2.2, 2.3, median 2.2, never 2.5.
    const sample = stintFuelPerLap(state);
    expect(sample?.liters).toBeCloseTo(2.2, 9);
    expect(sample?.laps).toBe(3);
    expect(sample?.lastSampleLap).toBe(9);
  });

  it("reads pit road from CarIdxOnPitRoad when OnPitRoad is not sent", () => {
    const fromSlots = drive.frames.map(({ OnPitRoad, ...rest }) => ({
      ...rest,
      CarIdxOnPitRoad: [OnPitRoad === true, false],
    }));
    const again = trackLaps(fromSlots, { playerCarIdx: PLAYER });
    expect(laps(again.events).map(summary)).toEqual(laps(events).map(summary));
  });
});

describe("caution and off-track laps", () => {
  // Laps 2..6 after a half lap 1, all 90 s.
  // Lap 2: green, 2.4 L. Lap 3: caution bit 0x4000 from 0.3 to 0.6, 1.6 L.
  // Lap 4: off track (surface 0) at 0.5, 2.45 L. Lap 5: green, 2.4 L.
  // Lap 6: waving yellow 0x0100 at 0.2, 2.0 L.
  // Green laps 2 and 5: median (2.4 + 2.4) / 2 = 2.4.
  const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
  drive.lap_(90, 2.4).lap_(90, 2.4);
  drive.lap_(90, 1.6, (f) =>
    f >= 0.3 && f <= 0.6
      ? { SessionFlags: GREEN_FLAGS | CAUTION_FLAGS.CAUTION }
      : {},
  );
  drive.lap_(90, 2.45, (f) =>
    Math.abs(f - 0.5) < 1e-9
      ? { PlayerTrackSurface: TRACK_SURFACE.OFF_TRACK }
      : {},
  );
  drive.lap_(90, 2.4);
  drive.lap_(90, 2.0, (f) =>
    Math.abs(f - 0.2) < 1e-9
      ? { SessionFlags: CAUTION_FLAGS.YELLOW_WAVING }
      : {},
  );
  drive.drive(0.1, 90, 2.4);
  const { state, events } = trackLaps(drive.frames);

  it("excludes the caution, off-track and yellow laps", () => {
    expect(laps(events).map(summary)).toEqual([
      { lap: 1, classification: "excluded", reasons: ["joined_mid_lap"] },
      { lap: 2, classification: "green", reasons: [] },
      { lap: 3, classification: "excluded", reasons: ["caution"] },
      { lap: 4, classification: "excluded", reasons: ["off_track"] },
      { lap: 5, classification: "green", reasons: [] },
      { lap: 6, classification: "excluded", reasons: ["caution"] },
    ]);
    expect(stintFuelPerLap(state)).toEqual({
      liters: expect.closeTo(2.4, 9),
      laps: 2,
      lastSampleLap: 5,
    });
  });

  it("does not count the green, start-light or debris bits as caution", () => {
    const step = stepTracker(initialTrackerState(), {
      SessionTime: 0,
      Lap: 1,
      LapDistPct: 0.5,
      FuelLevel: 10,
      OnPitRoad: false,
      SessionFlags: GREEN_FLAGS | 0x0040 | 0x10000000,
    });
    expect(step.state.lap.reasons).toEqual(["joined_mid_lap"]);
  });

  it("marks not-in-world and tow samples as incomplete", () => {
    let state = initialTrackerState();
    state = stepTracker(state, {
      SessionTime: 0,
      Lap: 1,
      LapDistPct: 0.5,
      FuelLevel: 10,
      OnPitRoad: false,
      PlayerTrackSurface: TRACK_SURFACE.NOT_IN_WORLD,
      PlayerCarTowTime: 12,
    }).state;
    expect(state.lap.reasons).toEqual([
      "joined_mid_lap",
      "not_in_world",
      "tow",
    ]);
  });
});

describe("a fuel jump off pit road (a reset)", () => {
  // Half lap 1, then laps 2 and 3 at 2.4 L (stint 1), from 60 L:
  // 58.8 at line 2, 56.4 at line 3, 54.0 at line 4.
  // Lap 4: at half distance (52.8 L) the level jumps by +20 L, off pit road.
  // Laps 5 and 6: 2.6 L each. Stint 2 median 2.6, not mixed with 2.4.
  const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
  drive.lap_(90, 2.4).lap_(90, 2.4).lap_(90, 2.4);
  drive.drive(0.5, 90, 2.4).jumpFuel(20).drive(1, 90, 2.4);
  drive.lap_(90, 2.6).lap_(90, 2.6).drive(0.1, 90, 2.6);
  const { state, events } = trackLaps(drive.frames);

  it("excludes the lap, starts a new stint and resets the median", () => {
    expect(laps(events).map(summary)).toEqual([
      { lap: 1, classification: "excluded", reasons: ["joined_mid_lap"] },
      { lap: 2, classification: "green", reasons: [] },
      { lap: 3, classification: "green", reasons: [] },
      { lap: 4, classification: "excluded", reasons: ["refuel"] },
      { lap: 5, classification: "green", reasons: [] },
      { lap: 6, classification: "green", reasons: [] },
    ]);
    const ended = ofType(events, "stint_ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ stint: 1, cause: "refuel", greenLaps: 2 });
    expect(ofType(events, "stint_started").map((e) => e.cause)).toEqual([
      "session_start",
      "refuel",
    ]);
    // The jump sample: 52.8 + 20 - 2.4 / 900 L.
    const refuel = ofType(events, "refuel")[0] as RefuelEvent;
    expect(refuel.onPitRoad).toBe(false);
    expect(refuel.fromLiters).toBeCloseTo(52.8, 9);
    expect(refuel.toLiters).toBeCloseTo(72.8 - 2.4 / 900, 9);
    expect(stintFuelPerLap(state)).toEqual({
      liters: expect.closeTo(2.6, 9),
      laps: 2,
      lastSampleLap: 6,
    });
    expect(ofType(events, "pit_entry")).toEqual([]);
  });

  it("does not take fuel slosh under the threshold for a refuel", () => {
    // +/-0.05 L of slosh on every sample. Lap deltas then vary by up to 0.1 L
    // but the median of 5 laps stays within 2% of 2.4.
    const noisy = new Drive(
      { lap: 1, dist: 0.5, fuel: 60 },
      () => ({}),
      (k) => 0.05 * Math.sin(k * 0.7),
    );
    noisy.lap_(90, 2.4);
    for (let i = 0; i < 5; i += 1) {
      noisy.lap_(90, 2.4);
    }
    noisy.drive(0.1, 90, 2.4);
    const result = trackLaps(noisy.frames);
    expect(ofType(result.events, "refuel")).toEqual([]);
    expect(
      laps(result.events).filter((l) => l.classification === "green"),
    ).toHaveLength(5);
    const liters = stintFuelPerLap(result.state)?.liters ?? 0;
    expect(Math.abs(liters - 2.4) / 2.4).toBeLessThan(0.02);
  });
});

describe("noisy fuel per lap: why the median", () => {
  // Green laps of 2.40, 2.38, 2.95, 2.41, 2.39 L (one lap with a fuel reading
  // that is off, or a lap that is not caught by any flag).
  // Sorted: 2.38, 2.39, 2.40, 2.41, 2.95. Median 2.40.
  // Mean: 12.53 / 5 = 2.506, 4.4% above the 2.40 the car really uses.
  const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
  drive.lap_(90, 2.4);
  for (const liters of [2.4, 2.38, 2.95, 2.41, 2.39]) {
    drive.lap_(90, liters);
  }
  drive.drive(0.1, 90, 2.4);
  const { state } = trackLaps(drive.frames);

  it("returns 2.40, not the 2.506 mean", () => {
    const sample = stintFuelPerLap(state);
    expect(sample?.liters).toBeCloseTo(2.4, 9);
    expect(sample?.laps).toBe(5);
    const mean = (2.4 + 2.38 + 2.95 + 2.41 + 2.39) / 5;
    expect(mean).toBeCloseTo(2.506, 9);
    expect(Math.abs(mean - 2.4) / 2.4).toBeGreaterThan(0.02);
  });

  it("median handles even counts and empty input", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1])).toBe(2);
    expect(median([5, 1, 3])).toBe(3);
  });
});

describe("fuelUseRate: FuelUsePerHour is kg/h", () => {
  it("converts with a valid density", () => {
    // 90 kg/h / 0.75 kg/L = 120 L/h. Over a 90 s lap: 120 * 90 / 3600 = 3.0 L.
    // Read as L/h (the legacy mistake) it would be 2.25 L/lap, so range
    // would look 120 / 90 = 33% longer than it is.
    expect(fuelUseRate(90, 0.75, 90)).toEqual({
      status: "ok",
      kgPerHour: 90,
      densityKgPerLiter: 0.75,
      litersPerHour: 120,
      litersPerLap: expect.closeTo(3, 9),
    });
    expect(fuelUseRate(90, 0.75)).toMatchObject({ litersPerLap: null });
    expect(fuelUseRate(90, 0.75, 0)).toMatchObject({ litersPerLap: null });
  });

  it("omits the rate when the density is missing or invalid", () => {
    expect(fuelUseRate(90, undefined, 90)).toEqual({
      status: "omitted",
      reason: "no_density",
    });
    expect(fuelUseRate(90, null)).toEqual({
      status: "omitted",
      reason: "no_density",
    });
    for (const bad of [0, -0.75, 1.5, Number.NaN, 0.1]) {
      expect(fuelUseRate(90, bad)).toEqual({
        status: "omitted",
        reason: "invalid_density",
      });
    }
    expect(fuelUseRate(undefined, 0.75)).toEqual({
      status: "omitted",
      reason: "no_fuel_use_rate",
    });
    expect(fuelUseRate(-1, 0.75)).toEqual({
      status: "omitted",
      reason: "invalid_fuel_use_rate",
    });
  });
});

describe("laps left", () => {
  it("uses SessionLapsRemainEx for a lap-limited race, with no 10,000-lap shortcut", () => {
    const state = initialTrackerState();
    const frame: TrackerFrame = {
      SessionTime: 0,
      Lap: 1,
      LapDistPct: 0,
      FuelLevel: 10,
      SessionLapsRemainEx: 12,
    };
    expect(lapsLeft(state, frame)).toEqual({
      status: "ok",
      kind: "laps",
      lapsRemaining: 12,
      distance: { kind: "laps", lapsRemaining: 12 },
    });
    // 15,000 laps is a lap count, not "unlimited". Only 32767 means timed.
    expect(
      lapsLeft(state, { ...frame, SessionLapsRemainEx: 15000 }),
    ).toMatchObject({ kind: "laps", lapsRemaining: 15000 });
    expect(
      lapsLeft(state, { ...frame, SessionLapsRemainEx: undefined }),
    ).toEqual({ status: "unknown", reasons: ["no_session_laps"] });
    expect(lapsLeft(state, { ...frame, SessionLapsRemainEx: -1 })).toEqual({
      status: "unknown",
      reasons: ["invalid_session_laps"],
    });
  });

  // Timed race. Car 0 is the player, car 1 the overall leader, car 2 is third.
  // Leader: 95 s laps from the line at t = 0, so it crosses at 95, 190, 285,
  // 380 s and is at 0.9 of a lap at t = 465.5 s (95 * 4.9).
  // Player: 100 s laps from 0.845 of lap 1, so line at 15.5 s, green laps 2..5
  // to 415.5 s, then at 0.5 at 465.5 s.
  const leaderPerLap = 95 * HZ;
  const timed = new Drive({ lap: 1, dist: 0.845, fuel: 60 }, (k) => ({
    CarIdxLapDistPct: [0, (k % leaderPerLap) / leaderPerLap, 0.2],
    CarIdxPosition: [2, 1, 3],
    CarIdxLastLapTime: [-1, -1, -1],
  }));
  timed.lap_(100, 2.4);
  for (let i = 0; i < 4; i += 1) {
    timed.lap_(100, 2.4);
  }
  timed.drive(0.5, 100, 2.4);
  const result = trackLaps(timed.frames, { playerCarIdx: PLAYER });
  const last = timed.frames[timed.frames.length - 1] as TrackerFrame;

  it("measures the leader's lap and the player's lap", () => {
    expect(last.SessionTime).toBeCloseTo(465.5, 9);
    expect(result.state.cars[1]?.lapTimes).toEqual(
      [95, 95, 95].map((t) => expect.closeTo(t, 9)),
    );
    expect(playerLapTimeS(result.state)).toBeCloseTo(100, 9);
  });

  it("leader crosses 0.5 s before zero: one more lap", () => {
    // Leader at 0.9: line in 0.1 * 95 = 9.5 s. Clock 10 s: it crosses before
    // zero, so it runs one more lap and takes the flag at 9.5 + 95 = 104.5 s.
    // Player at 0.5 of a 100 s lap: line in 50 s, then again at 150 s, which
    // is the first crossing after 104.5. That is 2 laps counting the current.
    const left = lapsLeft(result.state, {
      ...last,
      SessionLapsRemainEx: 32767,
      SessionTimeRemain: 10,
    });
    expect(left).toMatchObject({
      status: "ok",
      kind: "timed",
      lapsRemaining: 2,
      leaderCarIdx: 1,
      leaderIsPlayer: false,
      leaderLapTimeSource: "measured",
      playerLapTimeS: expect.closeTo(100, 9),
      leaderLapFraction: expect.closeTo(0.9, 9),
      leaderFinishInS: expect.closeTo(104.5, 6),
      assumptions: [
        "timed_race_ends_at_leader_first_crossing_after_zero",
        "player_laps_follow_leader_finish",
      ],
    });
  });

  it("leader crosses 0.5 s after zero: that crossing is the flag", () => {
    // Clock 9 s, leader line in 9.5 s: the flag falls at 9.5 s. The player's
    // next line is in 50 s, after the flag: 1 lap, the current one.
    const left = lapsLeft(result.state, {
      ...last,
      SessionTimeRemain: 9,
    });
    expect(left).toMatchObject({
      kind: "timed",
      lapsRemaining: 1,
      leaderFinishInS: expect.closeTo(9.5, 6),
    });
    if (left.status === "ok" && left.kind === "timed") {
      expect(left.distance).toEqual({
        kind: "timed",
        secondsRemaining: 9,
        leader: {
          lapTimeS: expect.closeTo(95, 9),
          lapFraction: expect.closeTo(0.9, 9),
        },
      });
    }
  });

  it("follows the leader, not the player: unknown when the leader is missing", () => {
    expect(
      lapsLeft(result.state, { ...last, CarIdxPosition: [2, 0, 3] }),
    ).toEqual({ status: "unknown", reasons: ["leader_unknown"] });
    expect(
      lapsLeft(result.state, {
        ...last,
        CarIdxLapDistPct: [0.5, -1, 0.2],
      }),
    ).toEqual({ status: "unknown", reasons: ["leader_not_in_frame"] });
    expect(
      lapsLeft(result.state, { ...last, CarIdxPosition: undefined }),
    ).toEqual({ status: "unknown", reasons: ["no_positions"] });
    expect(lapsLeft(result.state, { ...last, SessionTimeRemain: -1 })).toEqual({
      status: "unknown",
      reasons: ["clock_not_started"],
    });
    expect(
      lapsLeft(result.state, { ...last, SessionTimeRemain: undefined }),
    ).toEqual({ status: "unknown", reasons: ["no_time_remaining"] });
  });

  it("uses the SDK last lap for the leader until a lap is measured, and says so", () => {
    const fresh = initialTrackerState();
    const frame: TrackerFrame = {
      ...last,
      CarIdxLastLapTime: [-1, 96, -1],
    };
    // No player lap time yet either.
    expect(lapsLeft(fresh, frame)).toEqual({
      status: "unknown",
      reasons: ["unknown_player_lap_time"],
    });
    expect(lapsLeft(fresh, { ...frame, CarIdxLastLapTime: undefined })).toEqual(
      {
        status: "unknown",
        reasons: ["unknown_leader_lap_time", "unknown_player_lap_time"],
      },
    );
    const withPlayer = { ...fresh, greenLapTimes: [100] };
    expect(lapsLeft(withPlayer, frame)).toMatchObject({
      kind: "timed",
      leaderLapTimeS: 96,
      leaderLapTimeSource: "sdk_last_lap",
      leaderIsPlayer: null,
    });
  });

  it("ignores a pace-lap CarIdxLastLapTime until the leader has a racing lap", () => {
    // Leader car 1: 150 s pace, then 90 s racing. Player car 0: 60 s racing
    // laps after the same pace, so the player has a green lap while the
    // leader still has none measured. CarIdxLastLapTime then still holds
    // the 150 s pace lap. Using it would stretch the leader's finish.
    const frames: TrackerFrame[] = [];
    const push = (
      sample: number,
      player: number,
      leader: number,
      state: number,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: sample / HZ,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - sample / HZ / 30,
        SessionState: state,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - sample / HZ,
        OnPitRoad: false,
        CarIdxLapDistPct: [player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, false],
      });
    };
    push(0, 0.98, 0.98, 3, -1);
    push(1, 0.99, 0.99, 3, -1);
    const paceSamples = 150 * HZ;
    for (let sample = 0; sample < paceSamples; sample += 1) {
      const frac = sample / paceSamples;
      push(sample + 2, frac, frac, 3, -1);
    }
    // Green at the line: iRacing writes the pace lap into LastLapTime.
    push(paceSamples + 2, 0, 0, SDK_STATE_RACING, 150);
    const playerLap = 60 * HZ;
    const leaderLap = 90 * HZ;
    const afterPlayerLap = paceSamples + 2 + playerLap;
    for (let sample = 1; sample <= playerLap; sample += 1) {
      push(
        paceSamples + 2 + sample,
        (sample % playerLap) / playerLap,
        sample / leaderLap,
        SDK_STATE_RACING,
        150,
      );
    }
    const mid = trackLaps(frames, { playerCarIdx: PLAYER });
    const midFrame = frames[frames.length - 1] as TrackerFrame;
    expect(midFrame.SessionTime).toBeCloseTo(afterPlayerLap / HZ, 9);
    expect(playerLapTimeS(mid.state)).toBeCloseTo(60, 9);
    expect(mid.state.cars[1]?.lapTimes).toEqual([]);
    expect(lapsLeft(mid.state, midFrame)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });

    // First racing lap done: LastLapTime is 90 s, and the leader clock
    // records that lap. The estimate uses the measured time.
    for (let sample = playerLap + 1; sample <= leaderLap; sample += 1) {
      push(
        paceSamples + 2 + sample,
        (sample % playerLap) / playerLap,
        (sample % leaderLap) / leaderLap,
        SDK_STATE_RACING,
        sample < leaderLap ? 150 : 90,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const racedFrame = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.cars[1]?.lapTimes).toEqual([expect.closeTo(90, 9)]);
    expect(lapsLeft(raced.state, racedFrame)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: expect.closeTo(90, 9),
      leaderLapTimeSource: "measured",
    });
  });

  it("ignores an out-lap CarIdxLastLapTime until the leader has a racing lap", () => {
    // No pace: SessionState is racing from the start. Leader car 1 leaves
    // pit road and takes 120 s to reach the line. Player car 0 is already
    // on 60 s laps. After the out lap, LastLapTime is 120 s and the leader
    // still has no measured racing lap.
    const frames: TrackerFrame[] = [];
    const push = (
      sample: number,
      player: number,
      leader: number,
      leaderOnPit: boolean,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: sample / HZ,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - sample / HZ / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - sample / HZ,
        OnPitRoad: false,
        CarIdxLapDistPct: [player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, leaderOnPit],
      });
    };
    const outSamples = 120 * HZ;
    const playerLap = 60 * HZ;
    // Leader from 0.10 on pit road to the line; player from 0 on 60 s laps.
    for (let sample = 0; sample <= outSamples; sample += 1) {
      const leader =
        sample === outSamples ? 0 : 0.1 + (0.9 * sample) / outSamples;
      const player = (sample % playerLap) / playerLap;
      const lastLap = sample < outSamples ? -1 : 120;
      push(sample, player, leader, sample < outSamples / 2, lastLap);
    }
    const afterOut = trackLaps(frames, { playerCarIdx: PLAYER });
    const outFrame = frames[frames.length - 1] as TrackerFrame;
    expect(playerLapTimeS(afterOut.state)).toBeCloseTo(60, 9);
    expect(afterOut.state.cars[1]?.lapTimes).toEqual([]);
    expect(lapsLeft(afterOut.state, outFrame)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });

    const raceSamples = 90 * HZ;
    for (let sample = 1; sample <= raceSamples; sample += 1) {
      const t = outSamples + sample;
      push(
        t,
        (t % playerLap) / playerLap,
        sample === raceSamples ? 0 : sample / raceSamples,
        false,
        sample < raceSamples ? 120 : 90,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const racedFrame = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.cars[1]?.lapTimes).toEqual([expect.closeTo(90, 9)]);
    expect(lapsLeft(raced.state, racedFrame)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: expect.closeTo(90, 9),
      leaderLapTimeSource: "measured",
    });
  });

  it("does not record a later out lap in the leader clock", () => {
    // Leader car 1 already has a measured 90 s lap, then pits and takes
    // 120 s to the next line. That out lap must not enter lapTimes: the
    // median of 90 and 120 would be 105 s.
    const frames: TrackerFrame[] = [];
    const push = (
      sample: number,
      leader: number,
      leaderOnPit: boolean,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: sample / HZ,
        Lap: 2,
        LapDistPct: 0.2,
        FuelLevel: 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - sample / HZ,
        OnPitRoad: false,
        CarIdxLapDistPct: [0.2, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, leaderOnPit],
      });
    };
    const raceSamples = 90 * HZ;
    for (let sample = 0; sample <= raceSamples * 2; sample += 1) {
      const leader =
        sample === raceSamples * 2 ? 0 : (sample % raceSamples) / raceSamples;
      push(sample, leader, false, sample < raceSamples * 2 ? -1 : 90);
    }
    const outSamples = 120 * HZ;
    for (let sample = 1; sample <= outSamples; sample += 1) {
      const leader = sample === outSamples ? 0 : sample / outSamples;
      push(
        raceSamples * 2 + sample,
        leader,
        sample < outSamples / 2,
        sample < outSamples ? 90 : 120,
      );
    }
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.cars[1]?.lapTimes).toEqual([expect.closeTo(90, 9)]);
  });

  it("ignores a pace-lap LastLapTime when every formation frame was invalid", () => {
    // Player LapDistPct is -1 for the whole formation (not in the world), so
    // every player frame is invalid and stepTracker returns early. SessionState
    // is still 3. After green, LastLapTime holds the 150 s pace lap. Without
    // setting sawNonRacing on that invalid path, the 150 s time is used.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      player: number,
      leader: number,
      state: number,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionState: state,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, false],
      });
    };
    // Invalid formation: player distance -1, leader still moving on a 150 s lap.
    for (let sample = 0; sample <= 20; sample += 1) {
      push(sample / HZ, -1, sample / (150 * HZ), 3, -1);
    }
    // Green. Two player laps give a measured time; the first crossing after
    // tracking starts has no start. Leader stays short of the line.
    const greenAt = 21 / HZ;
    push(greenAt, 0, 0, SDK_STATE_RACING, 150);
    const playerLap = 60 * HZ;
    const leaderLap = 90 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      push(
        greenAt + sample / HZ,
        (sample % playerLap) / playerLap,
        (sample / leaderLap) * 0.4,
        SDK_STATE_RACING,
        150,
      );
    }
    const mid = trackLaps(frames, { playerCarIdx: PLAYER });
    const midFrame = frames[frames.length - 1] as TrackerFrame;
    expect(mid.state.sawNonRacing).toBe(true);
    expect(playerLapTimeS(mid.state)).toBeCloseTo(60, 9);
    expect(mid.state.cars[1]?.lapTimes).toEqual([]);
    expect(lapsLeft(mid.state, midFrame)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("keeps an out lap out of the SDK fallback after a gap on that lap", () => {
    // Leader leaves pit road and takes 120 s to the line. A 2 s tracking gap
    // in the middle of that out lap currently drops startedOnPit, so the next
    // crossing treats the lap as a racing lap and LastLapTime 120 s is used.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      player: number,
      leader: number,
      leaderOnPit: boolean,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, leaderOnPit],
      });
    };
    const outLapS = 120;
    const playerLapS = 60;
    // Gap after the leader has left pit road, still on the out lap. A gap
    // while still on pit would set startedOnPit again from the reconnect.
    const gapAtS = 80;
    const gapS = 2;
    // Before the gap: leader from 0.10 on pit road, off pit after 60 s.
    for (let sample = 0; sample <= gapAtS * HZ; sample += 1) {
      const timeS = sample / HZ;
      const leader = 0.1 + (0.9 * timeS) / outLapS;
      const player = (timeS % playerLapS) / playerLapS;
      push(timeS, player, leader, timeS < outLapS / 2, -1);
    }
    // 2 s gap, then continue the out lap to the line at t = 122 s.
    for (let sample = 1; sample <= (outLapS - gapAtS) * HZ; sample += 1) {
      const timeS = gapAtS + gapS + sample / HZ;
      const along = gapAtS + sample / HZ;
      const leader = along >= outLapS ? 0 : 0.1 + (0.9 * along) / outLapS;
      const player = (timeS % playerLapS) / playerLapS;
      const lastLap = along < outLapS ? -1 : 120;
      push(timeS, player, leader, along < outLapS / 2, lastLap);
    }
    // The gap broke the player's lap. Two more player laps give a measured
    // green time, while the leader is still on the first racing lap.
    const outEndS = gapAtS + gapS + (outLapS - gapAtS);
    for (let sample = 1; sample <= playerLapS * HZ * 2; sample += 1) {
      const timeS = outEndS + sample / HZ;
      const player = (sample % (playerLapS * HZ)) / (playerLapS * HZ);
      const leader = 0.05 + (0.4 * sample) / (playerLapS * HZ * 2);
      push(timeS, player, leader, false, 120);
    }
    const afterOut = trackLaps(frames, { playerCarIdx: PLAYER });
    const outFrame = frames[frames.length - 1] as TrackerFrame;
    expect(playerLapTimeS(afterOut.state)).not.toBeNull();
    expect(afterOut.state.cars[1]?.lapTimes).toEqual([]);
    expect(lapsLeft(afterOut.state, outFrame)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("keeps caution laps out of the leader lap-time median", () => {
    // Review probe: a 90.2 s racing lap and a 140 s caution lap gave a
    // 115.1 s median. The caution lap must not enter the clock.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      player: number,
      leader: number,
      flags: number,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: flags,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, false],
      });
    };
    const greenLapS = 90.2;
    const cautionLapS = 140;
    const playerLapS = 60;
    const greenSamples = Math.round(greenLapS * HZ);
    // Two samples before the line so the first racing lap has a start.
    push(0, 0.98, 0.98, GREEN_FLAGS, -1);
    push(1 / HZ, 0.99, 0.99, GREEN_FLAGS, -1);
    for (let sample = 0; sample <= greenSamples; sample += 1) {
      const timeS = 2 / HZ + sample / HZ;
      const leader = sample === greenSamples ? 0 : sample / greenSamples;
      const player = (timeS % playerLapS) / playerLapS;
      push(
        timeS,
        player,
        leader,
        GREEN_FLAGS,
        sample < greenSamples ? -1 : greenLapS,
      );
    }
    const afterGreen = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(afterGreen.state.cars[1]?.lapTimes).toEqual([
      expect.closeTo(greenLapS, 9),
    ]);
    const cautionSamples = cautionLapS * HZ;
    const greenEndS = 2 / HZ + greenLapS;
    for (let sample = 1; sample <= cautionSamples; sample += 1) {
      const timeS = greenEndS + sample / HZ;
      const leader = sample === cautionSamples ? 0 : sample / cautionSamples;
      const player = (timeS % playerLapS) / playerLapS;
      push(
        timeS,
        player,
        leader,
        GREEN_FLAGS | CAUTION_FLAGS.CAUTION,
        sample < cautionSamples ? greenLapS : cautionLapS,
      );
    }
    const afterCaution = trackLaps(frames, { playerCarIdx: PLAYER });
    const cautionFrame = frames[frames.length - 1] as TrackerFrame;
    expect(afterCaution.state.cars[1]?.lapTimes).toEqual([
      expect.closeTo(greenLapS, 9),
    ]);
    expect(lapsLeft(afterCaution.state, cautionFrame)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: expect.closeTo(greenLapS, 9),
      leaderLapTimeSource: "measured",
    });
  });

  it("does not use a lap-1 caution as the only leader lap-time sample", () => {
    // Session starts racing under caution. Leader's first lap is 140 s.
    // That lap must not become the measured median or the SDK fallback.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      player: number,
      leader: number,
      flags: number,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: flags,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, false],
      });
    };
    const cautionLapS = 140;
    const playerLapS = 60;
    const cautionFlags = GREEN_FLAGS | CAUTION_FLAGS.CAUTION;
    push(0, 0.98, 0.98, cautionFlags, -1);
    push(1 / HZ, 0.99, 0.99, cautionFlags, -1);
    const cautionSamples = cautionLapS * HZ;
    for (let sample = 0; sample <= cautionSamples; sample += 1) {
      const timeS = 2 / HZ + sample / HZ;
      const leader = sample === cautionSamples ? 0 : sample / cautionSamples;
      const player = (timeS % playerLapS) / playerLapS;
      push(
        timeS,
        player,
        leader,
        cautionFlags,
        sample < cautionSamples ? -1 : cautionLapS,
      );
    }
    // Caution ends. Player caution laps are excluded, so run two green
    // player laps for a measured time. Leader stays short of the next line.
    const greenStartS = 2 / HZ + cautionLapS;
    const playerLap = playerLapS * HZ;
    const playerAtGreen = (cautionSamples % playerLap) / playerLap;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      const player = (playerAtGreen + sample / playerLap) % 1;
      push(
        greenStartS + sample / HZ,
        player,
        0.01 + (0.2 * sample) / (playerLap * 2),
        GREEN_FLAGS,
        cautionLapS,
      );
    }
    const tracked = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(playerLapTimeS(tracked.state)).toBeCloseTo(60, 9);
    expect(tracked.state.cars[1]?.lapTimes).toEqual([]);
    expect(lapsLeft(tracked.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("keeps a caution exclusion when it was seen only on invalid distances", () => {
    // Valid green samples, then a short caution while the player or the
    // leader is at -1, then valid green again, all within the 1 s gap.
    // The completed leader lap must stay out of the clock. The invalid
    // samples must not invent a crossing or move lastDist.
    const run = (who: "player" | "leader"): void => {
      const frames: TrackerFrame[] = [];
      const push = (
        timeS: number,
        player: number,
        leader: number,
        flags: number,
      ) => {
        frames.push({
          SessionTime: timeS,
          Lap: 2,
          LapDistPct: player,
          FuelLevel: 40 - timeS / 30,
          SessionState: SDK_STATE_RACING,
          SessionFlags: flags,
          SessionLapsRemainEx: 32767,
          SessionTimeRemain: 3600 - timeS,
          OnPitRoad: false,
          CarIdxLapDistPct: [player, leader],
          CarIdxPosition: [2, 1],
          CarIdxLastLapTime: [-1, -1],
          CarIdxOnPitRoad: [false, false],
        });
      };
      const lapS = 90;
      const lapSamples = lapS * HZ;
      push(0, 0.98, 0.98, GREEN_FLAGS);
      push(1 / HZ, 0.99, 0.99, GREEN_FLAGS);
      // First racing lap so the next lap has a measured start.
      for (let sample = 0; sample <= lapSamples; sample += 1) {
        const dist = sample === lapSamples ? 0 : sample / lapSamples;
        push(2 / HZ + sample / HZ, dist, dist, GREEN_FLAGS);
      }
      const lapStartS = 2 / HZ + lapS;
      const cautionAt = Math.round(0.3 * lapSamples);
      const cautionLen = 3;
      for (let sample = 1; sample <= lapSamples; sample += 1) {
        const dist = sample === lapSamples ? 0 : sample / lapSamples;
        const inCaution =
          sample >= cautionAt && sample < cautionAt + cautionLen;
        const player = inCaution && who === "player" ? -1 : dist;
        const leader = inCaution && who === "leader" ? -1 : dist;
        push(
          lapStartS + sample / HZ,
          player,
          leader,
          inCaution ? GREEN_FLAGS | CAUTION_FLAGS.CAUTION : GREEN_FLAGS,
        );
      }
      const afterInvalidCount =
        frames.length - lapSamples + cautionAt + cautionLen - 1;
      const beforeInvalid = trackLaps(
        frames.slice(0, afterInvalidCount - cautionLen),
        {
          playerCarIdx: PLAYER,
        },
      );
      const afterInvalid = trackLaps(frames.slice(0, afterInvalidCount), {
        playerCarIdx: PLAYER,
      });
      const tracked = trackLaps(frames, { playerCarIdx: PLAYER });
      expect(tracked.state.cars[1]?.lapTimes).toEqual([
        expect.closeTo(lapS, 9),
      ]);
      expect(tracked.state.cars[1]?.lastCrossS).toBeCloseTo(
        lapStartS + lapS,
        6,
      );
      expect(afterInvalid.state.cars[1]?.lastDist).toBe(
        beforeInvalid.state.cars[1]?.lastDist,
      );
      expect(afterInvalid.state.cars[1]?.lastTimeS).toBe(
        beforeInvalid.state.cars[1]?.lastTimeS,
      );
      expect(afterInvalid.state.cars[1]?.lastCrossS).toBe(
        beforeInvalid.state.cars[1]?.lastCrossS,
      );
    };
    run("player");
    run("leader");
  });

  it("keeps a caution exclusion across a gap that drops the car clock wrap", () => {
    // Caution starts, then a 2 s gap, then green to the line. wrap === null
    // on the reconnect must keep startedOnCaution, or the lap enters the
    // clock.
    const frames: TrackerFrame[] = [];
    const push = (timeS: number, dist: number, flags: number) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: dist,
        FuelLevel: 40 - timeS / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: flags,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [dist, dist],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, -1],
        CarIdxOnPitRoad: [false, false],
      });
    };
    const lapS = 90;
    const lapSamples = lapS * HZ;
    const cautionFlags = GREEN_FLAGS | CAUTION_FLAGS.CAUTION;
    push(0, 0.98, GREEN_FLAGS);
    push(1 / HZ, 0.99, GREEN_FLAGS);
    const cautionAt = Math.round(0.3 * lapSamples);
    for (let sample = 0; sample <= cautionAt; sample += 1) {
      push(
        2 / HZ + sample / HZ,
        sample === 0 ? 0 : sample / lapSamples,
        sample >= cautionAt - 2 ? cautionFlags : GREEN_FLAGS,
      );
    }
    const gapS = 2;
    const lapStartS = 2 / HZ;
    for (let sample = cautionAt + 1; sample <= lapSamples; sample += 1) {
      const dist = sample === lapSamples ? 0 : sample / lapSamples;
      push(lapStartS + gapS + sample / HZ, dist, GREEN_FLAGS);
    }
    // Gap broke the player lap. Two green player laps give a measured time
    // while the leader stays short of the next line.
    const afterLapS = lapStartS + gapS + lapS;
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      frames.push({
        SessionTime: afterLapS + sample / HZ,
        Lap: 3,
        LapDistPct: (sample % playerLap) / playerLap,
        FuelLevel: 30 - sample / HZ / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600,
        OnPitRoad: false,
        CarIdxLapDistPct: [
          (sample % playerLap) / playerLap,
          (0.3 * sample) / (playerLap * 2),
        ],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, 140],
        CarIdxOnPitRoad: [false, false],
      });
    }
    const tracked = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(tracked.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(tracked.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(tracked.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("marks caution when CarIdxLapDistPct is missing", () => {
    // Valid clocks, then caution frames with no CarIdxLapDistPct, then
    // valid green to the line. The completed leader lap must stay out.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      dist: number,
      flags: number,
      withCars: boolean,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: dist,
        FuelLevel: 40 - timeS / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: flags,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: withCars ? [dist, dist] : undefined,
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, -1],
        CarIdxOnPitRoad: [false, false],
      });
    };
    const lapS = 90;
    const lapSamples = lapS * HZ;
    push(0, 0.98, GREEN_FLAGS, true);
    push(1 / HZ, 0.99, GREEN_FLAGS, true);
    for (let sample = 0; sample <= lapSamples; sample += 1) {
      const dist = sample === lapSamples ? 0 : sample / lapSamples;
      push(2 / HZ + sample / HZ, dist, GREEN_FLAGS, true);
    }
    const lapStartS = 2 / HZ + lapS;
    const cautionAt = Math.round(0.3 * lapSamples);
    for (let sample = 1; sample <= lapSamples; sample += 1) {
      const dist = sample === lapSamples ? 0 : sample / lapSamples;
      const missing = sample >= cautionAt && sample < cautionAt + 3;
      push(
        lapStartS + sample / HZ,
        dist,
        missing ? GREEN_FLAGS | CAUTION_FLAGS.CAUTION : GREEN_FLAGS,
        !missing,
      );
    }
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.cars[1]?.lapTimes).toEqual([expect.closeTo(lapS, 9)]);
  });
});

describe("breaks, unknowns and housekeeping", () => {
  const base: TrackerFrame = {
    SessionTime: 0,
    Lap: 3,
    LapDistPct: 0.9,
    FuelLevel: 30,
    OnPitRoad: false,
  };

  function at(
    timeS: number,
    dist: number,
    extra: Partial<TrackerFrame> = {},
  ): TrackerFrame {
    return { ...base, SessionTime: timeS, LapDistPct: dist, ...extra };
  }

  function run(
    frames: readonly TrackerFrame[],
    options?: LapTrackerOptions,
  ): LapCompletedEvent[] {
    return laps(trackLaps(frames, options).events);
  }

  it("a time gap breaks the lap: the next crossing has no lap time", () => {
    const out = run([
      at(0, 0.96),
      at(0.5, 0.99),
      at(1, 0.02, { Lap: 4 }), // line: lap 3 done (joined mid-lap)
      at(1.5, 0.05, { Lap: 4 }),
      at(5, 0.5, { Lap: 4 }), // 3.5 s gap
      at(5.5, 0.53, { Lap: 4 }),
      at(6, 0.56, { Lap: 4 }),
    ]);
    expect(out).toHaveLength(1);
    const brokenThenLine = run([
      at(0, 0.97),
      at(0.5, 0.01, { Lap: 4 }),
      at(5, 0.96, { Lap: 4 }),
      at(5.5, 0.99, { Lap: 4 }),
      at(6, 0.02, { Lap: 5 }),
    ]);
    expect(brokenThenLine.map(summary)).toEqual([
      { lap: 3, classification: "excluded", reasons: ["joined_mid_lap"] },
      { lap: 4, classification: "excluded", reasons: ["time_gap"] },
    ]);
    expect(brokenThenLine[1]?.lapTimeS).toBeNull();
    expect(brokenThenLine[1]?.fuelUsedLiters).toBeNull();
  });

  it("a position jump or a session change breaks the lap", () => {
    const jumped = run([
      at(0, 0.97),
      at(0.5, 0.01, { Lap: 4 }),
      at(1, 0.5, { Lap: 4 }), // half a lap in 0.5 s
      at(1.5, 0.97, { Lap: 4 }), // and back
      at(2, 0.01, { Lap: 5 }),
    ]);
    expect(jumped.map((l) => l.reasons)).toEqual([
      ["joined_mid_lap"],
      ["position_jump"],
    ]);
    const changed = trackLaps([
      at(0, 0.9, { SessionNum: 1 }),
      at(0.5, 0.92, { SessionNum: 2 }),
      at(1, 0.94, { SessionNum: 2 }),
    ]);
    expect(changed.state.lap.reasons).toEqual([
      "joined_mid_lap",
      "session_change",
    ]);
    expect(
      changed.events.filter((e) => e.type !== "lap_completed"),
    ).toMatchObject([
      { type: "stint_started", stint: 1, cause: "session_start" },
      { type: "stint_ended", stint: 1, cause: "session_change" },
      { type: "stint_started", stint: 2, cause: "session_start" },
    ]);
  });

  it("a session change on pit road waits for pit exit to start a stint", () => {
    const changed = trackLaps([
      at(0, 0.9, { SessionNum: 1 }),
      at(0.5, 0.92, { SessionNum: 2, OnPitRoad: true }),
    ]);
    expect(changed.state.stint).toBeNull();
    expect(changed.state.lap.reasons).toEqual([
      "joined_mid_lap",
      "session_change",
      "out_lap",
      "pit",
    ]);
  });

  it("a session change in the pits has no stint to end", () => {
    const changed = trackLaps([
      at(0, 0.9, { SessionNum: 1, OnPitRoad: true }),
      at(0.5, 0.92, { SessionNum: 2, OnPitRoad: true }),
    ]);
    expect(changed.events).toEqual([]);
    expect(changed.state.stint).toBeNull();
  });

  it("a tow back to the pits is a jump, a pit entry and incomplete", () => {
    const towed = trackLaps([
      at(0, 0.97),
      at(0.5, 0.01, { Lap: 4 }),
      at(1, 0.04, { Lap: 4 }),
      at(1.5, 0.6, {
        Lap: 4,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        PlayerCarTowTime: 30,
      }),
    ]);
    expect(towed.state.lap.reasons).toEqual([
      "position_jump",
      "in_lap",
      "pit",
      "tow",
    ]);
    expect(towed.state.lap.startTimeS).toBeNull();
    expect(towed.events.map((e) => e.type)).toEqual([
      "stint_started",
      "lap_completed",
      "pit_entry",
      "stint_ended",
    ]);
  });

  it("a reset that teleports mid-lap leaves the next lap incomplete", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4);
    drive.drive(0.3, 90, 2.4).teleport(0.7).drive(1, 90, 2.4);
    drive.lap_(90, 2.4).drive(0.1, 90, 2.4);
    expect(run(drive.frames).map(summary)).toEqual([
      { lap: 1, classification: "excluded", reasons: ["joined_mid_lap"] },
      { lap: 2, classification: "green", reasons: [] },
      { lap: 3, classification: "excluded", reasons: ["position_jump"] },
      { lap: 4, classification: "green", reasons: [] },
    ]);
  });

  it("an invalid frame breaks the lap and is skipped", () => {
    const tracked = trackLaps([
      at(0, 0.97),
      at(0.5, 0.01, { Lap: 4 }),
      at(1, Number.NaN, { Lap: 4 }),
      at(1.5, 0.05, { Lap: 4 }),
    ]);
    expect(tracked.state.lap.reasons).toEqual(["invalid_frame"]);
    expect(tracked.state.lap.startTimeS).toBeNull();
    expect(tracked.state.fuelLiters).toBe(30);
    const before = initialTrackerState();
    const step = stepTracker(before, at(0, 0.5, { FuelLevel: -1 }));
    expect(step.state.lap.reasons).toEqual(["invalid_frame"]);
    expect(step.state.started).toBe(false);
  });

  it("pit road unknown without OnPitRoad or a player slot: the lap is not green", () => {
    const frames = [
      at(0, 0.97),
      at(0.5, 0.01, { Lap: 4 }),
      at(1, 0.04, { Lap: 4 }),
    ].map(({ OnPitRoad, ...rest }) => ({
      ...rest,
      CarIdxOnPitRoad: [false],
    }));
    const tracked = trackLaps(frames);
    expect(tracked.state.lap.reasons).toEqual(["pit_unknown"]);
    expect(tracked.state.onPitRoad).toBeNull();
    // A player slot outside the array is unknown too.
    const outside = trackLaps(frames, { playerCarIdx: 5 });
    expect(outside.state.lap.reasons).toEqual(["pit_unknown"]);
  });

  it("a lap that burns no fuel is not green (fuel off, or a frozen reading)", () => {
    const out = run([
      at(0, 0.97),
      at(0.5, 0.0, { Lap: 4 }),
      ...Array.from({ length: 25 }, (_, i) =>
        at(1 + i * 0.5, ((i + 1) * 4) / 100, { Lap: 4 }),
      ),
      at(13.5, 0.02, { Lap: 5 }),
    ]);
    expect(out.map((l) => l.reasons)).toEqual([
      ["joined_mid_lap"],
      ["no_fuel_used"],
    ]);
    expect(out[1]?.fuelUsedLiters).toBe(0);
  });

  it("rolling back never counts as progress", () => {
    const out = run([
      at(0, 0.97),
      at(0.5, 0.99),
      at(1, 0.01, { Lap: 4 }),
      at(1.5, 0.99, { Lap: 3 }), // rolled back over the line
      at(2, 0.02, { Lap: 4 }),
      at(2.5, 0.04, { Lap: 4 }),
    ]);
    expect(out).toHaveLength(1);
  });

  it("joins on pit road without a stint and starts one at pit exit", () => {
    const tracked = trackLaps([
      at(0, 0.1, { OnPitRoad: true, PlayerCarInPitStall: true }),
      at(0.5, 0.11, { OnPitRoad: true }),
      at(1, 0.12),
    ]);
    expect(tracked.events.map((e) => e.type)).toEqual([
      "pit_exit",
      "stint_started",
    ]);
    expect(tracked.state.lap.reasons).toEqual([
      "joined_mid_lap",
      "out_lap",
      "pit",
    ]);
  });

  it("never mutates the state passed in", () => {
    const state = initialTrackerState({ playerCarIdx: 0 });
    const snapshot = JSON.stringify(state);
    const next = stepTracker(state, at(0, 0.9)).state;
    stepTracker(next, at(0.5, 0.95));
    expect(JSON.stringify(state)).toBe(snapshot);
    expect(next).not.toBe(state);
  });

  it("rejects bad options at setup", () => {
    expect(() => initialTrackerState({ maxDistanceStep: 0.6 })).toThrow();
    expect(() => initialTrackerState({ refuelThresholdLiters: 0 })).toThrow();
    expect(() => initialTrackerState({ playerCarIdx: -1 })).toThrow();
    expect(() => initialTrackerState({ lapTimeWindow: 0 })).toThrow();
    expect(() => initialTrackerState({ maxSampleGapS: 0 })).toThrow();
    expect(() => initialTrackerState({ refuelSettleS: -1 })).toThrow();
  });

  it("keeps only the last lapTimeWindow lap times", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4);
    for (const lapTime of [80, 90, 100]) {
      drive.lap_(lapTime, 2.4);
    }
    drive.drive(0.1, 90, 2.4);
    const { state } = trackLaps(drive.frames, { lapTimeWindow: 2 });
    expect(state.greenLapTimes).toEqual([
      expect.closeTo(90, 9),
      expect.closeTo(100, 9),
    ]);
  });
});

describe("leader clocks", () => {
  it("keeps a car's crossing across a single empty sample", () => {
    let state = initialTrackerState();
    const frame = (timeS: number, dist: number): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 1,
      LapDistPct: 0.5,
      FuelLevel: 10,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
    });
    for (const [t, d] of [
      [0, 0.99],
      [0.5, 0.01], // crossing
      [1, -1], // slot empty
      [1.5, 0.02],
      [2, 0.03],
    ] as const) {
      state = stepTracker(state, frame(t, d)).state;
    }
    expect(state.cars[0]?.lastCrossS).toBeCloseTo(0.25, 9);
    expect(state.cars[0]?.lapTimes).toEqual([]);
    // A frame with no CarIdx arrays leaves the clocks alone.
    const kept = stepTracker(state, {
      SessionTime: 2.5,
      Lap: 1,
      LapDistPct: 0.5,
      FuelLevel: 10,
      OnPitRoad: false,
    }).state;
    expect(kept.cars).toBe(state.cars);
    // A 2 s gap, or a jump, restarts the car's clock without a lap time.
    for (const [t, d] of [
      [3, 0.99],
      [3.5, 0.01], // crossing
      [5.5, 0.03], // gap
      [6, 0.5], // jump
      [6.5, 0.52],
    ] as const) {
      state = stepTracker(state, frame(t, d)).state;
    }
    expect(state.cars[0]?.lastCrossS).toBeNull();
    expect(state.cars[0]?.lapTimes).toEqual([]);
    // An empty slot that was never seen stays null.
    const empty = stepTracker(initialTrackerState(), frame(0, -1)).state;
    expect(empty.cars).toEqual([null]);
  });

  it("a duplicate frame between two normal frames keeps the crossing state", () => {
    // SessionTime 1.0 records the crossing. Repeating that sample (dt 0)
    // must leave lastCrossS in place. Without the fix, acceptedWrap
    // returns null and updateCars builds a fresh clock with lastCrossS
    // null.
    let state = initialTrackerState();
    const frame = (timeS: number, dist: number): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 2 : 1,
      LapDistPct: dist,
      FuelLevel: 10,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
    });
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
      [1.5, 0.04],
    ] as const) {
      state = stepTracker(state, frame(t, d)).state;
    }
    const crossedAt = state.cars[0]?.lastCrossS;
    expect(crossedAt).toBeCloseTo(0.6666666666666666, 9);
    const duplicate = stepTracker(state, frame(1.5, 0.04)).state;
    expect(duplicate.cars[0]?.lastCrossS).toBe(crossedAt);
    expect(duplicate.cars[0]?.lastDist).toBe(0.04);
    expect(duplicate.cars[0]?.lastTimeS).toBe(1.5);
    expect(duplicate.cars[0]?.lapTimes).toEqual(state.cars[0]?.lapTimes);
    expect(duplicate.cars[0]?.startedOnCaution).toBe(false);
    expect(duplicate.cars[0]?.startedOnPit).toBe(false);
    const next = stepTracker(duplicate, frame(2, 0.06)).state;
    expect(next.cars[0]?.lastCrossS).toBe(crossedAt);
  });

  it("a small-step dt-0 duplicate still keeps the car clock", () => {
    // EVA-99: SessionTime unchanged and distance within maxDistanceStep
    // (default 0.05) must keep lastDist, lastTimeS, lastCrossS and lapTimes.
    let state = initialTrackerState();
    const frame = (timeS: number, dist: number): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 2 : 1,
      LapDistPct: dist,
      FuelLevel: 10,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
    });
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
      [1.5, 0.04],
    ] as const) {
      state = stepTracker(state, frame(t, d)).state;
    }
    const crossedAt = state.cars[0]?.lastCrossS;
    expect(crossedAt).not.toBeNull();
    const duplicate = stepTracker(state, frame(1.5, 0.06)).state;
    expect(duplicate.cars[0]?.lastCrossS).toBe(crossedAt);
    expect(duplicate.cars[0]?.lastDist).toBe(0.04);
    expect(duplicate.cars[0]?.lastTimeS).toBe(1.5);
    expect(duplicate.cars[0]?.lapTimes).toEqual(state.cars[0]?.lapTimes);
  });

  it("a lap crossing right after a duplicate frame is still credited once", () => {
    // A dt 0 repeat sits between the sample before the line and the
    // crossing. That wrap must still be credited once. A later lap after
    // the same duplicate must still record one lap time. Without the fix
    // the duplicate drops lastCrossS, so the later wrap cannot measure
    // the lap.
    const samples: Array<readonly [number, number]> = [];
    let timeS = 0;
    let dist = 0.1;
    for (let i = 0; i < 50; i += 1) {
      samples.push([timeS, dist]);
      timeS += 0.5;
      dist += 0.04;
      if (dist >= 1) {
        dist -= 1;
      }
    }
    const frame = (sampleTimeS: number, sampleDist: number): TrackerFrame => ({
      SessionTime: sampleTimeS,
      Lap: sampleDist < 0.5 && sampleTimeS >= 2 ? 3 : 2,
      LapDistPct: sampleDist,
      FuelLevel: 10,
      OnPitRoad: false,
      CarIdxLapDistPct: [sampleDist],
    });
    const play = (
      rows: readonly (readonly [number, number])[],
    ): ReturnType<typeof trackLaps> =>
      trackLaps(
        rows.map(([sampleTimeS, sampleDist]) => frame(sampleTimeS, sampleDist)),
      );
    const baseline = play(samples);
    expect(baseline.state.cars[0]?.lapTimes).toHaveLength(1);
    const firstCrossAt = samples.findIndex((sample, index) => {
      const prev = samples[index - 1];
      return prev !== undefined && prev[1] > 0.9 && sample[1] < 0.1;
    });
    expect(firstCrossAt).toBeGreaterThan(0);
    const crossed = play(samples.slice(0, firstCrossAt + 1));
    expect(crossed.state.cars[0]?.lastCrossS).not.toBeNull();
    const beforeLine = samples[firstCrossAt - 1] as readonly [number, number];
    const line = samples[firstCrossAt] as readonly [number, number];
    const rightAfter = play([
      ...samples.slice(0, firstCrossAt),
      beforeLine,
      line,
    ]);
    expect(rightAfter.state.cars[0]?.lastCrossS).toBeCloseTo(
      crossed.state.cars[0]?.lastCrossS ?? Number.NaN,
      9,
    );
    expect(
      rightAfter.events.filter((event) => event.type === "lap_completed"),
    ).toHaveLength(1);
    const withDuplicate = play([
      ...samples.slice(0, firstCrossAt + 1),
      samples[firstCrossAt] as readonly [number, number],
      ...samples.slice(firstCrossAt + 1),
    ]);
    expect(withDuplicate.state.cars[0]?.lapTimes).toEqual(
      baseline.state.cars[0]?.lapTimes,
    );
    expect(withDuplicate.state.cars[0]?.lastCrossS).toBeCloseTo(
      baseline.state.cars[0]?.lastCrossS ?? Number.NaN,
      9,
    );
    expect(
      withDuplicate.events.filter((event) => event.type === "lap_completed"),
    ).toHaveLength(
      baseline.events.filter((event) => event.type === "lap_completed").length,
    );
  });

  it("a backwards SessionTime still resets the car clock", () => {
    let state = initialTrackerState();
    const frame = (timeS: number, dist: number): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 1,
      LapDistPct: dist,
      FuelLevel: 10,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
    });
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
    ] as const) {
      state = stepTracker(state, frame(t, d)).state;
    }
    expect(state.cars[0]?.lastCrossS).not.toBeNull();
    state = stepTracker(state, frame(0.7, 0.03)).state;
    expect(state.cars[0]?.lastCrossS).toBeNull();
    expect(state.lap.reasons).toContain("time_gap");
  });

  it("a duplicate frame after the leader crosses still lets the flag see that crossing", () => {
    // Without the duplicate, the flag one sample after the leader's
    // crossing sets leaderTaken. Dropping lastCrossS on dt 0 made that
    // check fail and left the extra lap in place.
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1.5 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: flag ? 0 : 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const crossed = [
      at(0, 0.9, 0.96, false),
      at(0.5, 0.94, 0.99, false),
      at(1, 0.97, 0.02, false),
      at(1.5, 0.99, 0.04, false),
    ];
    const flagFrame = at(2, 0.01, 0.06, true);
    const withDuplicate = trackLaps(
      [...crossed, crossed[3] as TrackerFrame, flagFrame],
      { playerCarIdx: PLAYER },
    );
    expect(withDuplicate.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    expect(lapsLeft(withDuplicate.state, flagFrame)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a dt-0 P1 distance jump drops the old crossing so the flag does not finish", () => {
    // P1 crosses, then a same-SessionTime sample jumps past maxDistanceStep
    // (teleport / tow). The checkered flag is first seen on the next frame.
    // Keeping lastCrossS across that jump made leaderTaken and finished
    // true with 0 laps left. The jump must fall through so the plan still
    // has a lap to run.
    const at = (timeS: number, dist: number, flag: boolean): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: flag ? 0 : 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
      CarIdxPosition: [1],
    });
    let state = initialTrackerState({ playerCarIdx: PLAYER });
    for (const frame of [
      at(0, 0.96, false),
      at(0.5, 0.99, false),
      at(1, 0.02, false),
      at(1.5, 0.04, false),
    ]) {
      state = stepTracker(state, frame).state;
    }
    expect(state.cars[0]?.lastCrossS).not.toBeNull();
    const jumped = stepTracker(state, at(1.5, 0.5, false)).state;
    expect(jumped.cars[0]?.lastCrossS).toBeNull();
    const flagFrame = at(2, 0.52, true);
    const flagged = stepTracker(jumped, flagFrame).state;
    expect(flagged.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    expect(lapsLeft(flagged, flagFrame)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a dt-0 P1 jump with the flag on that same frame does not finish", () => {
    // nextCheckered reads car clocks before updateCars. If the flag first
    // shows on the jump frame, the old lastCrossS must already be gone or
    // P1 is marked finished with 0 laps left.
    const at = (timeS: number, dist: number, flag: boolean): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: flag ? 0 : 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
      CarIdxPosition: [1],
    });
    let state = initialTrackerState({ playerCarIdx: PLAYER });
    for (const frame of [
      at(0, 0.96, false),
      at(0.5, 0.99, false),
      at(1, 0.02, false),
      at(1.5, 0.04, false),
    ]) {
      state = stepTracker(state, frame).state;
    }
    expect(state.cars[0]?.lastCrossS).not.toBeNull();
    const jumpFlag = at(1.5, 0.5, true);
    const jumped = stepTracker(state, jumpFlag).state;
    expect(jumped.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    expect(lapsLeft(jumped, jumpFlag)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
    const nextFlag = at(2, 0.52, true);
    const next = stepTracker(jumped, nextFlag).state;
    expect(next.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    expect(lapsLeft(next, nextFlag)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("an opponent P1 dt-0 jump does not take the flag from the old crossing", () => {
    // Player is P2. The leader crosses, then jumps on a dt-0 frame while
    // the flag first shows. leaderTaken must not come from that stale
    // lastCrossS.
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS >= 1 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: flag ? 0 : 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    let state = initialTrackerState({ playerCarIdx: PLAYER });
    for (const frame of [
      at(0, 0.8, 0.96, false),
      at(0.5, 0.84, 0.99, false),
      at(1, 0.88, 0.02, false),
      at(1.5, 0.92, 0.04, false),
    ]) {
      state = stepTracker(state, frame).state;
    }
    expect(state.cars[1]?.lastCrossS).not.toBeNull();
    const jumpFlag = at(1.5, 0.92, 0.5, true);
    const jumped = stepTracker(state, jumpFlag).state;
    expect(jumped.cars[1]?.lastCrossS).toBeNull();
    expect(jumped.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    expect(lapsLeft(jumped, jumpFlag)).toMatchObject({
      finished: false,
    });
  });

  it("a dt-0 jump across the S/F line uses wrap distance, not the raw delta", () => {
    // 0.04 to 0.90 looks like a wrap to wrapChange (raw delta 0.86), but
    // the unwrapped step is 0.14, still past maxDistanceStep 0.05. A small
    // wrap 0.99 to 0.01 is only 0.02 and must keep the clock.
    let state = initialTrackerState();
    const frame = (timeS: number, dist: number): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 2 : 1,
      LapDistPct: dist,
      FuelLevel: 10,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
    });
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
      [1.5, 0.04],
    ] as const) {
      state = stepTracker(state, frame(t, d)).state;
    }
    const crossedAt = state.cars[0]?.lastCrossS;
    expect(crossedAt).not.toBeNull();
    const jumped = stepTracker(state, frame(1.5, 0.9)).state;
    expect(jumped.cars[0]?.lastCrossS).toBeNull();

    // Drive on from the crossing to 0.99 so lastCrossS is set, then a
    // dt-0 sample at 0.01. Unwrapped step is 0.02, so the clock stays.
    let nearLine = state;
    let timeS = 2;
    let dist = 0.08;
    while (dist < 0.99) {
      nearLine = stepTracker(nearLine, frame(timeS, dist)).state;
      timeS += 0.5;
      dist = Math.min(0.99, dist + 0.04);
    }
    nearLine = stepTracker(nearLine, frame(timeS, 0.99)).state;
    const beforeWrap = nearLine.cars[0]?.lastCrossS;
    expect(beforeWrap).toBe(crossedAt);
    const smallWrap = stepTracker(nearLine, frame(timeS, 0.01)).state;
    expect(smallWrap.cars[0]?.lastCrossS).toBe(beforeWrap);
    expect(smallWrap.cars[0]?.lastDist).toBe(0.99);
    expect(smallWrap.cars[0]?.lastTimeS).toBe(timeS);
  });

  it("a same-time caution sample keeps lastCrossS and keeps the leader lap out of the median", () => {
    // Leader crosses on green, then a later green sample is repeated at
    // the same SessionTime with CAUTION. Timing must stay, and that lap
    // must not enter the leader clock. An identical green repeat stays a
    // no-op.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      dist: number,
      flags: number,
      withCars = true,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: dist < 0.5 && timeS >= 2 ? 3 : 2,
        LapDistPct: dist,
        FuelLevel: 40 - timeS / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: flags,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: withCars ? [dist, dist] : undefined,
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, 12.5],
        CarIdxOnPitRoad: [false, false],
      });
    };
    let timeS = 0;
    let dist = 0.1;
    const samples: Array<readonly [number, number]> = [];
    for (let i = 0; i < 80; i += 1) {
      samples.push([timeS, dist]);
      push(timeS, dist, GREEN_FLAGS);
      timeS += 0.5;
      dist += 0.04;
      if (dist >= 1) {
        dist -= 1;
      }
    }
    const crossings = samples
      .map((sample, index) => ({ sample, index }))
      .filter(({ sample, index }) => {
        const prev = samples[index - 1];
        return prev !== undefined && prev[1] > 0.9 && sample[1] < 0.1;
      });
    expect(crossings.length).toBeGreaterThanOrEqual(3);
    const secondCross = crossings[1]?.index ?? -1;
    const thirdCross = crossings[2]?.index ?? -1;
    const cautionAt = secondCross + 2;
    expect(cautionAt).toBeLessThan(thirdCross);
    const greenPrefix = frames.slice(0, cautionAt + 1);
    const afterGreen = trackLaps(greenPrefix, { playerCarIdx: PLAYER });
    const crossedAt = afterGreen.state.cars[1]?.lastCrossS;
    expect(crossedAt).not.toBeNull();
    expect(afterGreen.state.cars[1]?.lapTimes).toHaveLength(1);
    const identical = stepTracker(
      afterGreen.state,
      greenPrefix[greenPrefix.length - 1] as TrackerFrame,
    ).state;
    expect(identical.cars[1]?.lastCrossS).toBe(crossedAt);
    expect(identical.cars[1]?.lapTimes).toEqual(
      afterGreen.state.cars[1]?.lapTimes,
    );
    expect(identical.cars[1]?.startedOnCaution).toBe(false);
    const cautionSample = {
      ...(greenPrefix[greenPrefix.length - 1] as TrackerFrame),
      SessionFlags: GREEN_FLAGS | CAUTION_FLAGS.CAUTION,
    };
    const afterCaution = stepTracker(afterGreen.state, cautionSample);
    expect(afterCaution.state.cars[1]?.lastCrossS).toBe(crossedAt);
    expect(afterCaution.state.cars[1]?.lastDist).toBe(
      afterGreen.state.cars[1]?.lastDist,
    );
    expect(afterCaution.state.cars[1]?.startedOnCaution).toBe(true);
    const greenAgain = stepTracker(
      afterCaution.state,
      greenPrefix[greenPrefix.length - 1] as TrackerFrame,
    ).state;
    expect(greenAgain.cars[1]?.lastCrossS).toBe(crossedAt);
    expect(greenAgain.cars[1]?.startedOnCaution).toBe(true);
    const throughCautionLap = trackLaps(
      [
        ...greenPrefix,
        cautionSample,
        greenPrefix[greenPrefix.length - 1] as TrackerFrame,
        ...frames.slice(cautionAt + 1, thirdCross + 1),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(throughCautionLap.state.cars[1]?.lapTimes).toEqual(
      afterGreen.state.cars[1]?.lapTimes,
    );
    expect(throughCautionLap.state.cars[1]?.lastLapOnCaution).toBe(true);

    const missing = {
      ...cautionSample,
      CarIdxLapDistPct: undefined,
    };
    const afterMissing = stepTracker(afterGreen.state, missing);
    expect(afterMissing.state.cars[1]?.lastCrossS).toBe(crossedAt);
    expect(afterMissing.state.cars[1]?.startedOnCaution).toBe(true);
    const throughMissing = trackLaps(
      [...greenPrefix, missing, ...frames.slice(cautionAt + 1, thirdCross + 1)],
      { playerCarIdx: PLAYER },
    );
    expect(throughMissing.state.cars[1]?.lapTimes).toEqual(
      afterGreen.state.cars[1]?.lapTimes,
    );
    expect(throughMissing.state.cars[1]?.lastLapOnCaution).toBe(true);
  });

  it("a same-time pit sample keeps lastCrossS and marks the lap as an out lap", () => {
    let state = initialTrackerState();
    const frame = (
      timeS: number,
      dist: number,
      onPit: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 2 : 1,
      LapDistPct: dist,
      FuelLevel: 10,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
      CarIdxOnPitRoad: [onPit],
    });
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
      [1.5, 0.04],
    ] as const) {
      state = stepTracker(state, frame(t, d, false)).state;
    }
    const crossedAt = state.cars[0]?.lastCrossS;
    expect(crossedAt).not.toBeNull();
    state = stepTracker(state, frame(1.5, 0.04, true)).state;
    expect(state.cars[0]?.lastCrossS).toBe(crossedAt);
    expect(state.cars[0]?.startedOnPit).toBe(true);
    const missing = stepTracker(state, {
      ...frame(1.5, 0.04, true),
      CarIdxLapDistPct: undefined,
    }).state;
    expect(missing.cars[0]?.lastCrossS).toBe(crossedAt);
    expect(missing.cars[0]?.startedOnPit).toBe(true);
    state = stepTracker(state, frame(1.5, 0.04, false)).state;
    expect(state.cars[0]?.lastCrossS).toBe(crossedAt);
    expect(state.cars[0]?.startedOnPit).toBe(true);
    let timeS = 2;
    let dist = 0.08;
    while (dist <= 0.96 + 1e-9) {
      state = stepTracker(state, frame(timeS, dist, false)).state;
      timeS += 0.5;
      dist += 0.04;
    }
    state = stepTracker(state, frame(timeS, 0.99, false)).state;
    state = stepTracker(state, frame(timeS + 0.5, 0.02, false)).state;
    expect(state.cars[0]?.lapTimes).toEqual([]);
    expect(state.cars[0]?.lastLapOnPit).toBe(true);
  });

  it("a same-time SessionState below racing still drops the car lap start", () => {
    let state = initialTrackerState();
    const frame = (
      timeS: number,
      dist: number,
      sessionState: number,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 1,
      LapDistPct: dist,
      FuelLevel: 10,
      OnPitRoad: false,
      SessionState: sessionState,
      CarIdxLapDistPct: [dist],
    });
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
      [1.5, 0.04],
    ] as const) {
      state = stepTracker(state, frame(t, d, SDK_STATE_RACING)).state;
    }
    expect(state.cars[0]?.lastCrossS).not.toBeNull();
    state = stepTracker(state, frame(1.5, 0.04, 3)).state;
    expect(state.cars[0]?.lastCrossS).toBeNull();
    expect(state.sawNonRacing).toBe(true);
  });

  it("a backwards clock to a stale car timestamp still resets that clock", () => {
    let state = initialTrackerState();
    const frame = (timeS: number, dist: number): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 1,
      LapDistPct: 0.5,
      FuelLevel: 10,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
    });
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
      [1.5, -1],
      [2, -1],
    ] as const) {
      state = stepTracker(state, frame(t, d)).state;
    }
    expect(state.cars[0]?.lastCrossS).not.toBeNull();
    expect(state.cars[0]?.lastTimeS).toBe(1);
    state = stepTracker(state, frame(1, 0.04)).state;
    expect(state.cars[0]?.lastCrossS).toBeNull();
    expect(state.lap.reasons).toContain("time_gap");
  });

  it("a SessionNum change at the same SessionTime still clears the old clocks", () => {
    let state = initialTrackerState();
    const frame = (
      timeS: number,
      dist: number,
      sessionNum: number,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 1,
      LapDistPct: dist,
      FuelLevel: 10,
      SessionNum: sessionNum,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
    });
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
    ] as const) {
      state = stepTracker(state, frame(t, d, 2)).state;
    }
    expect(state.cars[0]?.lastCrossS).not.toBeNull();
    state = stepTracker(state, frame(1, 0.02, 3)).state;
    expect(state.sessionNum).toBe(3);
    expect(state.cars[0]?.lastCrossS).toBeNull();
    expect(state.lap.reasons).toContain("session_change");

    let missing = initialTrackerState();
    for (const [t, d] of [
      [0, 0.96],
      [0.5, 0.99],
      [1, 0.02],
    ] as const) {
      missing = stepTracker(missing, frame(t, d, 2)).state;
    }
    expect(missing.cars[0]?.lastCrossS).not.toBeNull();
    missing = stepTracker(missing, {
      ...frame(1, 0.02, 3),
      CarIdxLapDistPct: undefined,
    }).state;
    expect(missing.sessionNum).toBe(3);
    expect(missing.cars[0]?.lastCrossS).toBeUndefined();
    expect(missing.lap.reasons).toContain("session_change");
  });

  it("a same-time checkered sample still sees the leader crossing", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1.5 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: flag ? 0 : 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const crossed = [
      at(0, 0.9, 0.96, false),
      at(0.5, 0.94, 0.99, false),
      at(1, 0.97, 0.02, false),
      at(1.5, 0.99, 0.04, false),
    ];
    const flagOnDuplicate = at(1.5, 0.99, 0.04, true);
    const tracked = trackLaps([...crossed, flagOnDuplicate], {
      playerCarIdx: PLAYER,
    });
    expect(tracked.state.cars[1]?.lastCrossS).not.toBeNull();
    expect(tracked.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
  });
});

// iRacing SDK header values, written out here so the tests do not lean on the
// constants they check. irsdk_checkered is bit 0 of SessionFlags;
// irsdk_StateCheckered and irsdk_StateCoolDown are SessionState 5 and 6;
// IRSDK_UNLIMITED_TIME is 604800 s.
const SDK_CHECKERED = 0x0001;
const SDK_STATE_RACING = 4;
const SDK_STATE_COOL_DOWN = 6;
const SDK_UNLIMITED_TIME = 604800;

describe("checkered flag (EVA-67)", () => {
  it("exports the SDK values it assumes", () => {
    expect(CHECKERED_FLAG).toBe(SDK_CHECKERED);
    expect(SESSION_STATE).toEqual({
      RACING: SDK_STATE_RACING,
      CHECKERED: 5,
      COOL_DOWN: SDK_STATE_COOL_DOWN,
    });
    expect(UNLIMITED_TIME_S).toBe(SDK_UNLIMITED_TIME);
  });

  // Lap-limited. Player is car 0 and runs second to car 1.
  const flagged = (
    timeS: number,
    dist: number,
    extra: Partial<TrackerFrame> = {},
  ): TrackerFrame => ({
    SessionTime: timeS,
    Lap: 9,
    LapDistPct: dist,
    FuelLevel: 3.5,
    SessionNum: 2,
    SessionState: SDK_STATE_RACING,
    SessionFlags: GREEN_FLAGS,
    SessionLapsRemainEx: 1,
    OnPitRoad: false,
    CarIdxPosition: [2, 1],
    ...extra,
  });
  const checkered = { SessionFlags: GREEN_FLAGS | SDK_CHECKERED };

  it("lap-limited: counts only the current lap once the leader has the flag", () => {
    // The leader finished, so SessionLapsRemainEx is 0. The player is at 0.92
    // of its last lap: one lap to run, the current one.
    const { state } = trackLaps(
      [
        flagged(0, 0.9),
        flagged(0.5, 0.92, { ...checkered, SessionLapsRemainEx: 0 }),
      ],
      { playerCarIdx: PLAYER },
    );
    const frame = flagged(0.5, 0.92, { ...checkered, SessionLapsRemainEx: 0 });
    expect(lapsLeft(state, frame)).toEqual({
      status: "ok",
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
      distance: { kind: "laps", lapsRemaining: 1 },
    });
  });

  it("lap-limited: nothing left once the player crosses the line under the flag", () => {
    const frames = [
      flagged(0, 0.9),
      flagged(0.5, 0.92, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(1, 0.95, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(1.5, 0.98, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(2, 0.01, { ...checkered, SessionLapsRemainEx: 0, Lap: 10 }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    const left = lapsLeft(state, last);
    expect(left).toEqual({
      status: "ok",
      kind: "checkered",
      lapsRemaining: 0,
      finished: true,
      distance: { kind: "laps", lapsRemaining: 0 },
    });
    // planFuel takes 0 laps: nothing to finish, nothing to add, no stop.
    if (left.status !== "ok") {
      throw new Error("expected a distance");
    }
    const plan = planFuel({
      currentLap: 10,
      player: { lapTimeS: 90, lapFraction: 0.01 },
      fuelLiters: 0.4,
      tankLiters: 100,
      fuelPerLap: { liters: 3, laps: 4, lastSampleLap: 9 },
      distance: left.distance,
    });
    expect(plan).toMatchObject({
      status: "ok",
      lapsRemaining: 0,
      distanceLaps: 0,
      fuelToFinishLiters: 0,
      fuelToAddLiters: 0,
      dryOnLap: null,
      stops: [],
    });
  });

  it("the leader is done the moment the flag shows: its crossing raised it", () => {
    const { state } = trackLaps(
      [
        flagged(0, 0.98, { CarIdxPosition: [1, 2] }),
        flagged(0.5, 0.01, {
          ...checkered,
          Lap: 10,
          SessionLapsRemainEx: 0,
          CarIdxPosition: [1, 2],
        }),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
  });

  it("SessionState checkered counts as the flag, and cool-down means done", () => {
    const byState = trackLaps(
      [flagged(0, 0.9), flagged(0.5, 0.92, { SessionState: 5 })],
      { playerCarIdx: PLAYER },
    );
    expect(byState.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    const coolDown = trackLaps(
      [
        flagged(0, 0.9),
        flagged(0.5, 0.92, { SessionState: SDK_STATE_COOL_DOWN }),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(coolDown.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    // No flag and racing: nothing set.
    expect(
      trackLaps([flagged(0, 0.9), flagged(0.5, 0.92)]).state.checkered,
    ).toBeNull();
  });

  // Timed. Player is car 0 on 100 s laps, car 1 leads on 95 s laps from the
  // line at t = 0 (crossings at 95, 190, 285, 380 and 475 s). The clock hits
  // zero at 400 s, so the leader's crossing at 475 s takes the flag.
  const leaderPerLap = 95 * HZ;
  const timed = new Drive({ lap: 1, dist: 0.845, fuel: 60 }, (k) => ({
    SessionTimeRemain: Math.max(0, 400 - k / HZ),
    SessionFlags: k >= 4750 ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
    CarIdxLapDistPct: [0, (k % leaderPerLap) / leaderPerLap, 0.2],
    CarIdxPosition: [2, 1, 3],
    CarIdxLastLapTime: [-1, -1, -1],
  }));
  timed.lap_(100, 2.4);
  for (let i = 0; i < 4; i += 1) {
    timed.lap_(100, 2.4);
  }
  // Player line at 415.5 s; at 475.5 s it is at 0.6 of its last lap.
  timed.drive(0.6, 100, 2.4);
  const atFlag = trackLaps(timed.frames, { playerCarIdx: PLAYER });
  const flagFrame = timed.frames[timed.frames.length - 1] as TrackerFrame;

  it("timed: counts only the current lap once the leader has the flag", () => {
    // Before the fix the leader's next line, 94.5 s away, was taken as the
    // flag: the player's line in 40 s, then one more lap, 2 laps.
    expect(flagFrame.SessionTime).toBeCloseTo(475.5, 9);
    expect(flagFrame.SessionFlags).toBe(GREEN_FLAGS | SDK_CHECKERED);
    expect(lapsLeft(atFlag.state, flagFrame)).toEqual({
      status: "ok",
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
      distance: { kind: "laps", lapsRemaining: 1 },
    });
  });

  it("timed: nothing left once the player crosses the line under the flag", () => {
    const after = new Drive({ lap: 6, dist: 0.6, fuel: 40 }, () => ({
      SessionTimeRemain: 0,
      SessionFlags: GREEN_FLAGS | SDK_CHECKERED,
      CarIdxLapDistPct: [0, 0.4, 0.2],
      CarIdxPosition: [2, 1, 3],
    }));
    after.drive(1, 100, 2.4).drive(0.05, 100, 2.4);
    let state = atFlag.state;
    for (const frame of after.frames.slice(1)) {
      state = stepTracker(state, {
        ...frame,
        SessionTime: frame.SessionTime + 475.5,
      }).state;
    }
    const last = after.frames[after.frames.length - 1] as TrackerFrame;
    expect(lapsLeft(state, last)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 0,
      finished: true,
    });
  });

  it("a frame without the flag clears it", () => {
    const { state } = trackLaps(
      [
        flagged(0, 0.9),
        flagged(0.5, 0.92, checkered),
        flagged(1, 0.94, { SessionFlags: GREEN_FLAGS }),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(state.checkered).toBeNull();
  });

  it("a flag before the leader crosses does not finish a car that crosses then", () => {
    // Player is car 0, leader is car 1. The flag bit shows while the leader
    // is still at 0.95. The player crosses in that window and still has the
    // next lap to run once the leader actually takes the flag.
    const at = (
      timeS: number,
      player: number,
      leader: number,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: GREEN_FLAGS,
      SessionLapsRemainEx: 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
      ...extra,
    });
    const flag = { SessionFlags: GREEN_FLAGS | SDK_CHECKERED };
    const early = trackLaps(
      [at(0, 0.9, 0.9), at(0.5, 0.95, 0.95, flag), at(1, 0.02, 0.97, flag)],
      { playerCarIdx: PLAYER },
    );
    expect(early.state.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    const earlyFrame = at(1, 0.02, 0.97, flag);
    expect(lapsLeft(early.state, earlyFrame)).toMatchObject({
      kind: "laps",
      lapsRemaining: 5,
    });

    const taken = trackLaps(
      [
        at(0, 0.9, 0.9),
        at(0.5, 0.95, 0.95, flag),
        at(1, 0.02, 0.97, flag),
        at(1.5, 0.1, 0.01, flag),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(taken.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    expect(lapsLeft(taken.state, at(1.5, 0.1, 0.01, flag))).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("an invalid or jumping leader sample is not a crossing", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: GREEN_FLAGS,
      SessionLapsRemainEx: 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
      ...extra,
    });
    const flag = { SessionFlags: GREEN_FLAGS | SDK_CHECKERED };
    // 0.95 then -1 is not in the world. The clock rejects it, and so must
    // the flag: the player's later crossing does not finish them.
    const invalid = trackLaps(
      [
        at(0, 0.88, 0.93),
        at(0.5, 0.9, 0.95, flag),
        at(1, 0.95, -1, flag),
        at(1.5, 0.02, 0.96, flag),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(invalid.state.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });

    // 0.95 to 0.40 looks like a wrap to wrapChange, but the step is too big.
    const jumped = trackLaps(
      [
        at(0, 0.88, 0.93),
        at(0.5, 0.9, 0.95, flag),
        at(1, 0.95, 0.4, flag),
        at(1.5, 0.02, 0.42, flag),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(jumped.state.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
  });

  it("a flag one sample or a few samples after the leader crosses still finishes the player", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1.5 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const finish = (flagAt: number) => {
      const frames = [
        at(0, 0.9, 0.96, false),
        at(0.5, 0.94, 0.99, false),
        at(1, 0.97, 0.02, false),
      ];
      for (let i = 1; i <= flagAt; i += 1) {
        frames.push(at(1 + i * 0.5, 0.97, 0.02 + i * 0.01, i === flagAt));
      }
      const flagFrame = frames[frames.length - 1] as TrackerFrame;
      const before = trackLaps(frames, { playerCarIdx: PLAYER });
      expect(before.state.checkered?.leaderTaken).toBe(true);
      expect(lapsLeft(before.state, flagFrame)).toMatchObject({
        kind: "checkered",
        lapsRemaining: 1,
        finished: false,
      });
      const doneFrames = [
        ...frames,
        at(flagFrame.SessionTime + 0.5, 0.99, 0.08, true),
        at(flagFrame.SessionTime + 1, 0.02, 0.1, true),
      ];
      const done = trackLaps(doneFrames, { playerCarIdx: PLAYER });
      const last = doneFrames[doneFrames.length - 1] as TrackerFrame;
      expect(done.state.checkered).toEqual({
        finished: true,
        leaderTaken: true,
      });
      expect(lapsLeft(done.state, last)).toMatchObject({
        kind: "checkered",
        lapsRemaining: 0,
        finished: true,
      });
    };
    finish(1);
    finish(3);
  });

  it("a missing leader distance still treats the flag as the leader's finish", () => {
    const frame = (
      timeS: number,
      dist: number,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: GREEN_FLAGS,
      SessionLapsRemainEx: 5,
      OnPitRoad: false,
      CarIdxPosition: [2, 1],
      ...extra,
    });
    const { state } = trackLaps(
      [
        frame(0, 0.9),
        frame(0.5, 0.92, { SessionFlags: GREEN_FLAGS | SDK_CHECKERED }),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
  });

  it("a leader that vanishes and reappears past the line has not taken the flag", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const { state } = trackLaps(
      [
        at(0, 0.9, 0.95, false),
        at(0.5, 0.92, 0.95, true),
        at(1, 0.94, -1, true),
        at(1.5, 0.96, 0.2, true),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(state.checkered).toEqual({ finished: false, leaderTaken: false });
  });

  it("a flag more than 5 s after the leader crosses still finishes the player", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 8 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const frames = [
      at(0, 0.9, 0.96, false),
      at(0.5, 0.94, 0.99, false),
      at(1, 0.96, 0.02, false),
    ];
    for (let timeS = 1.5; timeS < 8; timeS += 0.5) {
      frames.push(at(timeS, 0.965, 0.02 + (timeS - 1) * 0.01, false));
    }
    frames.push(
      at(8, 0.97, 0.1, true),
      at(8.5, 0.99, 0.12, true),
      at(9, 0.02, 0.14, true),
    );
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(
      lapsLeft(state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({ kind: "checkered", lapsRemaining: 0, finished: true });
  });

  it("tracking that starts after the flag counts it even with the leader past halfway", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 0 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: GREEN_FLAGS | SDK_CHECKERED,
      SessionLapsRemainEx: 0,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const frames = [at(0, 0.96, 0.6), at(0.5, 0.99, 0.62), at(1, 0.02, 0.64)];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(lapsLeft(state, frames[2] as TrackerFrame)).toMatchObject({
      lapsRemaining: 0,
      finished: true,
    });
  });

  it("becoming P1 without crossing does not finish the player", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      position: readonly number[],
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: position,
    });
    const { state } = trackLaps(
      [
        at(0, 0.8, 0.96, [2, 1], false),
        at(0.5, 0.82, 0.99, [2, 1], false),
        at(1, 0.84, 0.02, [2, 1], true),
        at(1.5, 0.86, 0.04, [1, 2], true),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(lapsLeft(state, at(1.5, 0.86, 0.04, [1, 2], true))).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a late flag finishes the player when the player is the leader", () => {
    const at = (timeS: number, dist: number, flag: boolean): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
      CarIdxPosition: [1],
    });
    const frames = [
      at(0, 0.96, false),
      at(0.5, 0.99, false),
      at(1, 0.02, false),
    ];
    for (let timeS = 1.5; timeS < 8; timeS += 0.5) {
      frames.push(at(timeS, 0.02 + (timeS - 1) * 0.01, false));
    }
    frames.push(at(8, 0.1, true));
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(
      lapsLeft(state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({ lapsRemaining: 0, finished: true });
  });

  it("a single missing leader sample around the finish does not lose the flag", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 2 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const dropout = trackLaps(
      [
        at(0, 0.8, 0.96, false),
        at(0.5, 0.84, 0.99, false),
        at(1, 0.88, -1, true),
        at(1.5, 0.92, 0.02, true),
        at(2, 0.96, 0.04, true),
        at(2.5, 0.99, 0.06, true),
        at(3, 0.02, 0.08, true),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(dropout.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });

    const late = trackLaps(
      [
        at(0, 0.8, 0.96, false),
        at(0.5, 0.84, 0.99, false),
        at(1, 0.88, 0.02, false),
        at(1.5, 0.9, -1, false),
        at(2, 0.92, 0.04, true),
        at(2.5, 0.96, 0.06, true),
        at(3, 0.99, 0.08, true),
        at(3.5, 0.02, 0.1, true),
      ],
      { playerCarIdx: PLAYER },
    );
    expect(late.state.checkered).toEqual({ finished: true, leaderTaken: true });
  });

  it("tracking that starts after the flag finishes a leader already past the line", () => {
    const frame = (timeS: number, dist: number): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 10,
      LapDistPct: dist,
      FuelLevel: 8,
      SessionState: SDK_STATE_RACING,
      SessionFlags: GREEN_FLAGS | SDK_CHECKERED,
      SessionLapsRemainEx: 0,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
      CarIdxPosition: [1],
    });
    const { state } = trackLaps([frame(0, 0.2), frame(0.5, 0.25)], {
      playerCarIdx: PLAYER,
    });
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
  });

  it("past halfway, the grace window decides a leading player's late flag", () => {
    const at = (timeS: number, dist: number, flag: boolean): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
      CarIdxPosition: [1],
    });
    const cross = [
      at(0, 0.96, false),
      at(0.5, 0.99, false),
      at(1, 0.02, false),
    ];
    const withinFrames = [...cross];
    for (let step = 1; step <= 13; step += 1) {
      withinFrames.push(at(1 + step * 0.25, 0.02 + step * 0.04, step === 13));
    }
    const within = trackLaps(withinFrames, { playerCarIdx: PLAYER });
    expect(withinFrames[withinFrames.length - 1]?.LapDistPct).toBeGreaterThan(
      0.5,
    );
    expect(within.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    const lateFrames = [...cross];
    for (let step = 1; step <= 28; step += 1) {
      lateFrames.push(at(1 + step * 0.25, 0.02 + step * 0.03, step === 28));
    }
    const late = trackLaps(lateFrames, { playerCarIdx: PLAYER });
    expect(lateFrames[lateFrames.length - 1]?.LapDistPct).toBeGreaterThan(0.5);
    expect(late.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
  });

  it("inheriting P1 under halfway does not finish the player", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      position: readonly number[],
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: position,
    });
    const frames = [
      at(0, 0.96, 0.42, [2, 1], false),
      at(0.5, 0.99, 0.46, [2, 1], false),
      at(1, 0.02, 0.5, [2, 1], false),
    ];
    let player = 0.02;
    let leader = 0.5;
    let timeS = 1.5;
    while (leader < 0.98) {
      player += 0.02;
      leader = Math.min(0.98, leader + 0.03);
      frames.push(at(timeS, player, leader, [2, 1], false));
      timeS += 0.5;
    }
    player += 0.02;
    frames.push(at(timeS, player, 0.02, [2, 1], true));
    player += 0.01;
    frames.push(at(timeS + 0.5, player, 0.04, [1, 2], true));
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(
      lapsLeft(state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({ lapsRemaining: 1, finished: false });
  });

  it("a one-sample flag drop after inheriting P1 under halfway does not finish the player", () => {
    // Leader takes the flag, then the player inherits P1 under halfway
    // without crossing. A one-sample drop of the flag bit, with
    // SessionState still racing, must not treat the returning flag as
    // first sight: that would mark the player finished with a lap still
    // to run.
    const at = (
      timeS: number,
      player: number,
      leader: number,
      position: readonly number[],
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: position,
    });
    const frames = [
      at(0, 0.96, 0.42, [2, 1], false),
      at(0.5, 0.99, 0.46, [2, 1], false),
      at(1, 0.02, 0.5, [2, 1], false),
    ];
    let player = 0.02;
    let leader = 0.5;
    let timeS = 1.5;
    while (leader < 0.98) {
      player += 0.02;
      leader = Math.min(0.98, leader + 0.03);
      frames.push(at(timeS, player, leader, [2, 1], false));
      timeS += 0.5;
    }
    player += 0.02;
    frames.push(at(timeS, player, 0.02, [2, 1], true));
    player += 0.01;
    frames.push(at(timeS + 0.5, player, 0.04, [1, 2], true));
    const inherited = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(inherited.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    player += 0.01;
    frames.push({
      ...at(timeS + 1, player, 0.06, [1, 2], false),
      SessionLapsRemainEx: 0,
    });
    const dropped = trackLaps(frames, { playerCarIdx: PLAYER });
    const dropFrame = frames[frames.length - 1] as TrackerFrame;
    expect(dropped.state.checkered).toBeNull();
    expect(dropped.state.lastCheckered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    // RemainEx 0 on the dropped-bit frame must still plan the lap in
    // progress. Passing 0 through would under-fuel.
    expect(lapsLeft(dropped.state, dropFrame)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
    player += 0.01;
    frames.push(at(timeS + 1.5, player, 0.08, [1, 2], true));
    const returned = trackLaps(frames, { playerCarIdx: PLAYER });
    const flagFrame = frames[frames.length - 1] as TrackerFrame;
    expect(returned.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    expect(lapsLeft(returned.state, flagFrame)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
    // The next real crossing still finishes them.
    player = flagFrame.LapDistPct;
    let crossAt = flagFrame.SessionTime + 0.5;
    const finishFrames = [...frames];
    while (player < 0.96) {
      player = Math.min(0.96, player + 0.04);
      finishFrames.push(at(crossAt, player, 0.1, [1, 2], true));
      crossAt += 0.5;
    }
    finishFrames.push(
      at(crossAt, 0.99, 0.12, [1, 2], true),
      at(crossAt + 0.5, 0.02, 0.14, [1, 2], true),
    );
    const done = trackLaps(finishFrames, { playerCarIdx: PLAYER });
    expect(done.state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(
      lapsLeft(
        done.state,
        finishFrames[finishFrames.length - 1] as TrackerFrame,
      ),
    ).toMatchObject({ lapsRemaining: 0, finished: true });
  });

  it("inheriting P1 after a returning flag does not finish the player", () => {
    // EVA-98: the flag stays out more than 5 s, the old leader is past
    // halfway, the bit drops, the flag returns with the player still P2,
    // then P1 is inherited under halfway. The late-finish hold must keep
    // the player unfinished with 1 lap. Same when the leader slot reads
    // -1 on the returning frame.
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
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: position,
      ...extra,
    });
    const run = (leaderOnReturn: number) => {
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
      frames.push(
        at(t, player, leaderOnReturn, [2, 1], true, {
          CarIdxLapDistPct: [player, leaderOnReturn],
        }),
      );
      t += 0.1;
      player += 0.002;
      leader = Math.min(0.7, leader + 0.004);
      frames.push(
        at(t, player, leader, [1, 2], true, { SessionLapsRemainEx: 0 }),
      );
      expect(player).toBeLessThan(0.5);
      const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
      const last = frames[frames.length - 1] as TrackerFrame;
      expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
      expect(lapsLeft(state, last)).toMatchObject({
        kind: "checkered",
        lapsRemaining: 1,
        finished: false,
      });
    };
    run(0.66);
    run(-1);
  });

  it("a P2 crossing after a returning flag stays unfinished", () => {
    // Same drop as EVA-98, but the player stays P2 and crosses on the
    // next flag frame. v2 does not credit that crossing once the
    // returning frame recomputes leaderTaken false. Crediting it would
    // plan fewer laps than v2.
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
      ...extra,
    });
    const frames: TrackerFrame[] = [
      at(0, 0.96, 0.42, false),
      at(0.1, 0.99, 0.46, false),
      at(0.2, 0.02, 0.5, false),
    ];
    let t = 0.3;
    let player = 0.02;
    let leader = 0.5;
    while (leader < 0.98) {
      player += 0.004;
      leader = Math.min(0.98, leader + 0.006);
      frames.push(at(t, player, leader, false));
      t += 0.1;
    }
    player += 0.004;
    frames.push(at(t, player, 0.02, true));
    t += 0.1;
    leader = 0.02;
    const flagAt = t;
    while (t < flagAt + 6.2 || leader < 0.56) {
      player = Math.min(0.42, player + 0.002);
      leader = Math.min(0.62, leader + 0.004);
      frames.push(at(t, player, leader, true));
      t += 0.1;
    }
    leader = Math.min(0.62, leader + 0.004);
    frames.push(at(t, player, leader, false));
    t += 0.1;
    frames.push(at(t, 0.99, 0.66, true));
    t += 0.1;
    frames.push(at(t, 0.02, 0.7, true, { Lap: 10, SessionLapsRemainEx: 0 }));
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered?.finished).toBe(false);
    expect(lapsLeft(state, last)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a session change clears the retained checkered plan", () => {
    // P1 finishes under the flag, the bit drops, then the session changes
    // and the flag shows again with the player under halfway. Clearing
    // `lastCheckered` lets that new session take the flag as first sight.
    // Leaving the old plan in place would suppress that finish.
    const at = (
      timeS: number,
      dist: number,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist, 0.1],
      CarIdxPosition: [1, 2],
      ...extra,
    });
    const flaggedFrames = [
      at(0, 0.96),
      at(0.5, 0.99),
      at(1, 0.02, {
        SessionFlags: GREEN_FLAGS | SDK_CHECKERED,
        SessionLapsRemainEx: 0,
      }),
      at(1.5, 0.06, {
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 0,
      }),
    ];
    const dropped = trackLaps(flaggedFrames, { playerCarIdx: PLAYER });
    expect(dropped.state.checkered).toBeNull();
    expect(dropped.state.lastCheckered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    const changedFrame = {
      ...at(2, 0.2),
      SessionNum: 3,
      SessionLapsRemainEx: 0,
    };
    const changed = stepTracker(dropped.state, changedFrame);
    expect(changed.state.checkered).toBeNull();
    expect(changed.state.lastCheckered).toBeNull();
    expect(lapsLeft(changed.state, changedFrame)).toMatchObject({
      kind: "laps",
      lapsRemaining: 0,
    });
    const newFlagFrame = {
      ...at(2.5, 0.22),
      SessionNum: 3,
      SessionFlags: GREEN_FLAGS | SDK_CHECKERED,
      SessionLapsRemainEx: 0,
    };
    const fresh = stepTracker(changed.state, newFlagFrame);
    // The session-change frame already recorded the player, so this is
    // not a first-sight finish. The player has not crossed, the leader
    // has not taken the flag, and RemainEx 0 still plans the lap in
    // progress.
    expect(fresh.state.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    expect(fresh.state.lastCheckered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    expect(lapsLeft(fresh.state, newFlagFrame)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a crossing during a dropped flag bit stays unfinished until the next crossing", () => {
    // Conservative extra lap: the flag is down on the crossing frame, so
    // that crossing is not counted as the finish. The returning flag still
    // does not finish them until they cross again.
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 2 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 0,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const frames = [
      at(0, 0.9, 0.96, false),
      at(0.5, 0.94, 0.99, false),
      at(1, 0.97, 0.02, true),
      at(1.5, 0.99, 0.04, false),
      at(2, 0.02, 0.06, false),
    ];
    const crossedDuringDrop = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(crossedDuringDrop.state.checkered).toBeNull();
    expect(crossedDuringDrop.state.lastCheckered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    expect(
      lapsLeft(crossedDuringDrop.state, frames[4] as TrackerFrame),
    ).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
    frames.push(at(2.5, 0.06, 0.08, true));
    const returned = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(returned.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    expect(
      lapsLeft(returned.state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a returning flag after a drop does not keep a saved finish", () => {
    // Each case finishes or first-sights under the flag, drops the bit,
    // then shows it again. v2 treats that return as first sight and does
    // not always finish, so the plan must still have a lap left.
    const p1 = (
      timeS: number,
      dist: number,
      flag: boolean,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 0,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist, 0.4],
      CarIdxPosition: [1, 2],
      ...extra,
    });
    const expectLapLeft = (
      frames: readonly TrackerFrame[],
      label: string,
    ): void => {
      const tracked = trackLaps(frames, { playerCarIdx: PLAYER });
      const last = frames[frames.length - 1] as TrackerFrame;
      expect(tracked.state.checkered?.finished, label).toBe(false);
      expect(lapsLeft(tracked.state, last), label).toMatchObject({
        lapsRemaining: 1,
        finished: false,
      });
    };

    expectLapLeft(
      [p1(0, 0.2, true), p1(0.5, 0.21, false), p1(1, 0.22, true)],
      "tracking starts under the flag",
    );
    expectLapLeft(
      [
        p1(0, 0.2, true, { SessionLapsRemainEx: 0 }),
        p1(0.5, 0.21, false, { SessionLapsRemainEx: 0 }),
        p1(1, 0.22, true, { SessionLapsRemainEx: 0 }),
      ],
      "tracking starts under the flag with RemainEx 0",
    );

    const pastHalfway: TrackerFrame[] = [
      p1(0, 0.96, false),
      p1(0.5, 0.99, false),
      p1(1, 0.02, true),
    ];
    let dist = 0.02;
    let timeS = 1.5;
    while (dist < 0.56) {
      dist = Math.min(0.56, dist + 0.04);
      pastHalfway.push(p1(timeS, dist, true));
      timeS += 0.5;
    }
    const finishedPastHalfway = trackLaps(pastHalfway, {
      playerCarIdx: PLAYER,
    });
    expect(finishedPastHalfway.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    pastHalfway.push(p1(timeS, dist + 0.01, false));
    pastHalfway.push(p1(timeS + 0.5, dist + 0.02, true));
    expectLapLeft(pastHalfway, "P1 finish past halfway");

    const gapFinish = [
      p1(0, 0.96, false),
      p1(0.5, 0.99, false),
      p1(1, 0.02, false),
      p1(1.5, 0.9, false),
      p1(40, 0.02, true, { Lap: 11 }),
    ];
    const credited = trackLaps(gapFinish, { playerCarIdx: PLAYER });
    expect(credited.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    gapFinish.push(p1(40.5, 0.04, false, { Lap: 11 }));
    gapFinish.push(p1(41, 0.06, true, { Lap: 11 }));
    expectLapLeft(gapFinish, "P1 gap finish");

    const beforeChange = trackLaps([p1(0, 0.4, false)], {
      playerCarIdx: PLAYER,
    });
    const sessionFlag = stepTracker(
      beforeChange.state,
      p1(0.5, 0.2, true, { SessionNum: 3 }),
    );
    expect(sessionFlag.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    const afterSessionDrop = stepTracker(
      sessionFlag.state,
      p1(1, 0.21, false, { SessionNum: 3 }),
    );
    const sessionReturnFrame = p1(1.5, 0.22, true, { SessionNum: 3 });
    const afterSessionReturn = stepTracker(
      afterSessionDrop.state,
      sessionReturnFrame,
    );
    expect(afterSessionReturn.state.checkered?.finished).toBe(false);
    expect(
      lapsLeft(afterSessionReturn.state, sessionReturnFrame),
    ).toMatchObject({ lapsRemaining: 1, finished: false });

    expectLapLeft(
      [
        p1(0, 0.2, true, { SessionState: SDK_STATE_COOL_DOWN }),
        p1(0.5, 0.22, false),
        p1(1, 0.24, true),
      ],
      "cool-down then racing",
    );
    expectLapLeft(
      [
        p1(0, 0.2, true),
        p1(0.5, 0.22, true),
        p1(0.1, 0.18, false),
        p1(0.6, 0.23, true),
      ],
      "replay scrub",
    );
  });

  it("a P1 late finish under halfway stays unfinished when the flag drops and returns", () => {
    // P1 crosses, stays under halfway, and a late flag more than 5 s later
    // finishes them. The bit then drops and returns. Finish is recomputed
    // as first sight, and the saved leader-taken bit suppresses the late
    // path, so the player is unfinished with 1 lap. Keeping the saved
    // finish would plan 0. The extra lap is intended: the returning flag
    // never reuses a saved finish, because other finishes save the same
    // finished state, and one more lap is the safe plan.
    const at = (timeS: number, dist: number, flag: boolean): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 0,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist],
      CarIdxPosition: [1],
    });
    const frames = [
      at(0, 0.96, false),
      at(0.5, 0.99, false),
      at(1, 0.02, false),
    ];
    for (let timeS = 1.5; timeS < 8; timeS += 0.5) {
      frames.push(at(timeS, 0.02 + (timeS - 1) * 0.01, false));
    }
    frames.push(at(8, 0.1, true));
    const late = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(late.state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(
      lapsLeft(late.state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({
      kind: "checkered",
      lapsRemaining: 0,
      finished: true,
    });
    frames.push(at(8.5, 0.12, false));
    const dropped = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(dropped.state.checkered).toBeNull();
    expect(dropped.state.lastCheckered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    // RemainEx 0 on the drop still uses the saved finished plan.
    expect(
      lapsLeft(dropped.state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({
      kind: "checkered",
      lapsRemaining: 0,
      finished: true,
    });
    frames.push(at(9, 0.14, true));
    const returned = trackLaps(frames, { playerCarIdx: PLAYER });
    const returnFrame = frames[frames.length - 1] as TrackerFrame;
    expect(returnFrame.LapDistPct).toBeLessThan(0.5);
    expect(returned.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    expect(lapsLeft(returned.state, returnFrame)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
    // The next crossing finishes them again.
    frames.push(at(9.5, 0.99, true), at(10, 0.02, true));
    const done = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(done.state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(
      lapsLeft(done.state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({ lapsRemaining: 0, finished: true });
  });

  it("a returning flag still late-finishes when the saved leader-taken bit is false", () => {
    // EVA-98 dropped `returningAfterDrop` and now passes
    // `lastCheckered?.leaderTaken === true` on every flag frame. The
    // leader-taken check still matters: a flag that showed before the
    // leader took it must not suppress a later late finish. Player is P2,
    // crosses, and stays under halfway more than 5 s. The flag shows
    // while the leader is still short of the line, so leaderTaken is
    // false. The bit drops, then returns with the player P1 under
    // halfway. Current v2 late-finishes. Treating any saved checkered
    // state as suppress would leave them unfinished.
    const at = (
      timeS: number,
      player: number,
      leader: number,
      position: readonly number[],
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: position,
    });
    const frames = [
      at(0, 0.96, 0.4, [2, 1], false),
      at(0.5, 0.99, 0.42, [2, 1], false),
      at(1, 0.02, 0.44, [2, 1], false),
    ];
    let timeS = 1.5;
    let player = 0.02;
    let leader = 0.44;
    while (timeS < 7) {
      player = Math.min(0.4, player + 0.02);
      leader = Math.min(0.7, leader + 0.02);
      frames.push(at(timeS, player, leader, [2, 1], false));
      timeS += 0.5;
    }
    frames.push(at(timeS, player, leader, [2, 1], true));
    const flagged = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(flagged.state.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    expect(flagged.state.lastCheckered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    timeS += 0.5;
    player = Math.min(0.42, player + 0.02);
    leader = Math.min(0.74, leader + 0.02);
    frames.push(at(timeS, player, leader, [2, 1], false));
    const dropped = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(dropped.state.checkered).toBeNull();
    expect(dropped.state.lastCheckered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    timeS += 0.5;
    player = Math.min(0.44, player + 0.02);
    leader = Math.min(0.78, leader + 0.02);
    frames.push(at(timeS, player, leader, [1, 2], true));
    const returned = trackLaps(frames, { playerCarIdx: PLAYER });
    const returnFrame = frames[frames.length - 1] as TrackerFrame;
    expect(returnFrame.LapDistPct).toBeLessThan(0.5);
    expect(returnFrame.SessionTime - 1).toBeGreaterThan(5);
    expect(returned.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    expect(lapsLeft(returned.state, returnFrame)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 0,
      finished: true,
    });
  });

  it("a dropped flag bit with RemainEx above 0 does not reuse a saved finished plan", () => {
    // P1 finishes under the flag, then the bit drops while
    // SessionLapsRemainEx still says laps remain. The saved finished
    // plan is only for RemainEx 0. Passing it through here would report
    // 0 laps while RemainEx says more remain.
    const at = (
      timeS: number,
      dist: number,
      flag: boolean,
      remain: number,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS >= 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 20,
      SessionNum: 2,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: remain,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist, 0.4],
      CarIdxPosition: [1, 2],
    });
    const frames = [
      at(0, 0.96, false, 1),
      at(0.5, 0.99, false, 1),
      at(1, 0.02, true, 0),
    ];
    const finished = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(finished.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    frames.push(at(1.5, 0.04, false, 2));
    const dropped = trackLaps(frames, { playerCarIdx: PLAYER });
    const dropFrame = frames[frames.length - 1] as TrackerFrame;
    expect(dropped.state.checkered).toBeNull();
    expect(dropped.state.lastCheckered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    expect(lapsLeft(dropped.state, dropFrame)).toMatchObject({
      kind: "laps",
      lapsRemaining: 2,
    });
  });

  it("a leader back from -1 under an early flag has not taken it", () => {
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 5,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const frames = [
      at(0, 0.5, 0.96, false),
      at(0.5, 0.52, 0.99, false),
      at(1, 0.54, 0.02, false),
    ];
    let player = 0.54;
    let leader = 0.02;
    for (let timeS = 1.5; leader < 0.95; timeS += 0.5) {
      player = Math.min(0.9, player + 0.02);
      leader = Math.min(0.95, leader + 0.04);
      frames.push(at(timeS, player, leader, false));
    }
    const flagAt = (frames[frames.length - 1]?.SessionTime ?? 0) + 0.5;
    frames.push(at(flagAt, player, 0.95, true));
    for (let timeS = flagAt + 0.5; timeS <= flagAt + 13; timeS += 0.5) {
      frames.push(at(timeS, player, -1, true));
    }
    const backAt = flagAt + 13.5;
    frames.push(
      at(backAt, player, 0.2, true),
      at(backAt + 0.5, player, 0.22, true),
    );
    const before = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(before.state.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
    frames.push(
      at(backAt + 1, 0.94, 0.24, true),
      at(backAt + 1.5, 0.98, 0.26, true),
      at(backAt + 2, 0.02, 0.28, true),
    );
    const after = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(after.state.checkered).toEqual({
      finished: false,
      leaderTaken: false,
    });
  });

  it("a -1 LapDistPct frame is rejected and does not apply the flag", () => {
    // isValidFrame already drops LapDistPct outside 0 to 1, so a leading
    // player at -1 never reaches the halfway check. The previous valid
    // sample stays in last, and a later valid late flag still finishes.
    const at = (timeS: number, dist: number, flag: boolean): TrackerFrame => ({
      SessionTime: timeS,
      Lap: dist < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: dist,
      FuelLevel: 8,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [dist < 0 ? 0.2 : dist],
      CarIdxPosition: [1],
    });
    const frames = [
      at(0, 0.96, false),
      at(0.5, 0.99, false),
      at(1, 0.02, false),
    ];
    let dist = 0.02;
    let timeS = 1.5;
    while (dist < 0.2) {
      dist += 0.04;
      frames.push(at(timeS, dist, false));
      timeS += 0.5;
    }
    const beforeInvalid = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(beforeInvalid.state.checkered).toBeNull();
    const lastValid = frames[frames.length - 1] as TrackerFrame;
    frames.push(at(timeS, -1, true));
    const invalid = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(invalid.state.checkered).toBeNull();
    expect(invalid.state.last).toEqual({
      timeS: lastValid.SessionTime,
      dist: lastValid.LapDistPct,
      lap: lastValid.Lap,
    });
    expect(invalid.state.lap.reasons).toContain("invalid_frame");
    frames.push(at(timeS + 0.5, lastValid.LapDistPct + 0.02, true));
    const flagged = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(flagged.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
    expect(
      lapsLeft(flagged.state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({ lapsRemaining: 0, finished: true });
  });

  it("a crossing between the leader's finish and a late flag is planned one more lap", () => {
    // Deliberate: the same extra lap as the tracker before EVA-73. The
    // crossing is not counted as the finish, so one more lap is planned.
    const at = (
      timeS: number,
      player: number,
      leader: number,
      flag: boolean,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: player < 0.5 && timeS > 1 ? 10 : 9,
      LapDistPct: player,
      FuelLevel: 20,
      SessionState: SDK_STATE_RACING,
      SessionFlags: flag ? GREEN_FLAGS | SDK_CHECKERED : GREEN_FLAGS,
      SessionLapsRemainEx: 1,
      OnPitRoad: false,
      CarIdxLapDistPct: [player, leader],
      CarIdxPosition: [2, 1],
    });
    const frames = [
      at(0, 0.96, 0.97, false),
      at(0.5, 0.99, 0.99, false),
      at(1, 0.02, 0.02, false),
      at(1.5, 0.1, 0.08, true),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(lapsLeft(state, frames[3] as TrackerFrame)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });
});

describe("pace lap", () => {
  it("does not feed a formation lap to the green median", () => {
    // Start on the grid behind the line, so the formation lap has a measured
    // start. Without the SessionState gate that lap is green and the median
    // of 1.2 L and 3 L is 2.1 L. Parade: 150 s, 1.2 L, no caution bits.
    // Then one racing lap at 90 s and 3 L. Counting the formation lap would
    // make the median (1.2 + 3) / 2 = 2.1 L.
    const paceSamples = Math.round(0.02 * 150 * HZ) + 150 * HZ;
    const drive = new Drive({ lap: 0, dist: 0.98, fuel: 40 }, (sample) => ({
      SessionState: sample < paceSamples ? 3 : SDK_STATE_RACING,
    }));
    drive.drive(1, 150, 1.2).lap_(150, 1.2).lap_(90, 3).drive(0.1, 90, 3);
    const { state, events } = trackLaps(drive.frames);
    expect(laps(events).map(summary)).toEqual([
      {
        lap: 0,
        classification: "excluded",
        reasons: ["joined_mid_lap", "not_racing"],
      },
      { lap: 1, classification: "excluded", reasons: ["not_racing"] },
      { lap: 2, classification: "green", reasons: [] },
    ]);
    expect(stintFuelPerLap(state)).toEqual({
      liters: expect.closeTo(3, 9),
      laps: 1,
      lastSampleLap: 2,
    });
    expect(playerLapTimeS(state)).toBeCloseTo(90, 9);
  });

  it("does not record a pace lap when green comes before the line or on it", () => {
    // Leader is car 1. Two state-3 samples at 0.98 and 0.99 give the pace
    // lap a start, so a clock that keeps a crossing from SessionState 3
    // records 150 s. Then 150 s pace, then two 90 s racing laps. Green
    // either turns on at 0.95, before the line, or on the crossing frame
    // itself. Either way the recorded leader laps must be 90, 90.
    const leaderTimes = (greenAt: "before" | "line"): number[] => {
      const frames: TrackerFrame[] = [];
      const push = (sample: number, leader: number, state: number) => {
        frames.push({
          SessionTime: sample / HZ,
          Lap: 2,
          LapDistPct: 0.2,
          FuelLevel: 30,
          SessionState: state,
          SessionFlags: GREEN_FLAGS,
          SessionLapsRemainEx: 32767,
          SessionTimeRemain: 3600,
          OnPitRoad: false,
          CarIdxLapDistPct: [0.2, leader],
          CarIdxPosition: [2, 1],
          CarIdxLastLapTime: [-1, -1],
        });
      };
      push(0, 0.98, 3);
      push(1, 0.99, 3);
      const paceSamples = 150 * HZ;
      for (let sample = 0; sample < paceSamples; sample += 1) {
        const leader = sample / paceSamples;
        const greenEarly = greenAt === "before" && leader >= 0.95;
        push(sample + 2, leader, greenEarly ? SDK_STATE_RACING : 3);
      }
      // Crossing frame: green on the line, or already green.
      push(paceSamples + 2, 0, SDK_STATE_RACING);
      const raceSamples = 90 * HZ;
      for (let sample = 1; sample <= raceSamples * 2; sample += 1) {
        const leader = (sample % raceSamples) / raceSamples;
        push(paceSamples + 2 + sample, leader, SDK_STATE_RACING);
      }
      const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
      return [...(state.cars[1]?.lapTimes ?? [])];
    };
    expect(leaderTimes("before")).toEqual([90, 90]);
    expect(leaderTimes("line")).toEqual([90, 90]);
  });
});

describe("unlimited session time", () => {
  it("SessionTimeRemain at IRSDK_UNLIMITED_TIME is unknown, not a week-long race", () => {
    const frame: TrackerFrame = {
      SessionTime: 10,
      Lap: 2,
      LapDistPct: 0.5,
      FuelLevel: 30,
      SessionLapsRemainEx: 32767,
      SessionTimeRemain: SDK_UNLIMITED_TIME,
      CarIdxLapDistPct: [0.5, 0.3],
      CarIdxPosition: [2, 1],
      CarIdxLastLapTime: [-1, 95],
    };
    const state = { ...initialTrackerState(), greenLapTimes: [100] };
    expect(lapsLeft(state, frame)).toEqual({
      status: "unknown",
      reasons: ["unlimited_time"],
    });
    // A lap-limited session never reads the clock.
    expect(
      lapsLeft(state, { ...frame, SessionLapsRemainEx: 12 }),
    ).toMatchObject({ kind: "laps", lapsRemaining: 12 });
    // The sentinel counts down. A minute into an unlimited session is still
    // unlimited, not a 604700 s race.
    expect(lapsLeft(state, { ...frame, SessionTimeRemain: 604700 })).toEqual({
      status: "unknown",
      reasons: ["unlimited_time"],
    });
    expect(lapsLeft(state, { ...frame, SessionTimeRemain: 172800 })).toEqual({
      status: "unknown",
      reasons: ["unlimited_time"],
    });
    // A 24-hour clock, and one second under the cutoff, are real times.
    expect(
      lapsLeft(state, { ...frame, SessionTimeRemain: 86400 }),
    ).toMatchObject({ status: "ok", kind: "timed" });
    expect(
      lapsLeft(state, { ...frame, SessionTimeRemain: 172799 }),
    ).toMatchObject({ status: "ok", kind: "timed" });
  });
});

describe("session changes (EVA-66)", () => {
  const at = (
    timeS: number,
    dist: number,
    extra: Partial<TrackerFrame> = {},
  ): TrackerFrame => ({
    SessionTime: timeS,
    Lap: 3,
    LapDistPct: dist,
    FuelLevel: 30,
    OnPitRoad: false,
    ...extra,
  });

  const pushFormationFrame = (
    frames: TrackerFrame[],
    timeS: number,
    sessionNum: number | undefined,
    player: number,
    leader: number,
    state: number,
    leaderLastLap: number,
  ) => {
    const next: TrackerFrame = {
      SessionTime: timeS,
      Lap: 2,
      LapDistPct: player,
      FuelLevel: 40 - timeS / 30,
      SessionState: state,
      SessionFlags: GREEN_FLAGS,
      SessionLapsRemainEx: 32767,
      SessionTimeRemain: 3600 - timeS,
      OnPitRoad: false,
      CarIdxLapDistPct: [player < 0 ? 0.2 : player, leader],
      CarIdxPosition: [2, 1],
      CarIdxLastLapTime: [-1, leaderLastLap],
      CarIdxOnPitRoad: [false, false],
    };
    if (sessionNum !== undefined) {
      next.SessionNum = sessionNum;
    }
    frames.push(next);
  };

  const pushRacingLaps = (
    frames: TrackerFrame[],
    startS: number,
    sessionNum: number | undefined,
    leaderLastLap: number,
    leaderAtStart = 0,
  ) => {
    const playerLap = 60 * HZ;
    pushFormationFrame(
      frames,
      startS,
      sessionNum,
      0,
      leaderAtStart,
      SDK_STATE_RACING,
      leaderLastLap,
    );
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      pushFormationFrame(
        frames,
        startS + sample / HZ,
        sessionNum,
        (sample % playerLap) / playerLap,
        leaderAtStart + ((0.4 - leaderAtStart) * sample) / playerLap,
        SDK_STATE_RACING,
        leaderLastLap,
      );
    }
  };

  it("sees a session change right after an invalid frame", () => {
    const tracked = trackLaps([
      at(0, 0.9, { SessionNum: 1 }),
      at(0.5, 0.92, { SessionNum: 1 }),
      at(1, Number.NaN, { SessionNum: 1 }),
      at(1.5, 0.95, { SessionNum: 2 }),
    ]);
    expect(
      tracked.events.filter((e) => e.type !== "lap_completed"),
    ).toMatchObject([
      { type: "stint_started", stint: 1, cause: "session_start" },
      { type: "stint_ended", stint: 1, cause: "session_change", lap: 3 },
      { type: "stint_started", stint: 2, cause: "session_start" },
    ]);
    expect(tracked.state.sessionNum).toBe(2);
    expect(tracked.state.lap.reasons).toContain("session_change");
    // The same session after an invalid frame is not a change.
    const same = trackLaps([
      at(0, 0.9, { SessionNum: 1 }),
      at(1, Number.NaN, { SessionNum: 1 }),
      at(1.5, 0.95, { SessionNum: 1 }),
    ]);
    expect(ofType(same.events, "stint_ended")).toEqual([]);
  });

  // Practice: 110 s laps at 2 L, the tank run down to 13 L, car 1 on 110 s
  // laps too. Race: SessionTime starts again, 60 L on board, 90 s laps at
  // 3 L, car 1 on 90 s laps.
  function practiceThenRace(raceStart: Partial<TrackerFrame> = {}): {
    practice: TrackerFrame[];
    race: TrackerFrame[];
  } {
    const practice = new Drive({ lap: 1, dist: 0.5, fuel: 21 }, (k) => ({
      SessionNum: 1,
      CarIdxLapDistPct: [0, (k % 1100) / 1100],
    }));
    for (let i = 0; i < 4; i += 1) {
      practice.lap_(110, 2);
    }
    practice.drive(0.5, 110, 2);
    const race = new Drive(
      { lap: 0, dist: 0.9, fuel: 60, at: () => raceStart },
      (k) => ({ SessionNum: 2, CarIdxLapDistPct: [0, (k % 900) / 900] }),
    );
    race.drive(1, 90, 3);
    for (let i = 0; i < 3; i += 1) {
      race.lap_(90, 3);
    }
    race.drive(0.1, 90, 3);
    return { practice: practice.frames, race: race.frames };
  }

  it("resets refuel tracking, lap times and car clocks on a session change", () => {
    const { practice, race } = practiceThenRace();
    const before = trackLaps(practice, { playerCarIdx: PLAYER });
    expect(playerLapTimeS(before.state)).toBeCloseTo(110, 9);
    expect(before.state.fuelMin?.liters).toBeCloseTo(13, 9);

    let state = before.state;
    const events: TrackerEvent[] = [];
    for (const frame of race) {
      const step = stepTracker(state, frame);
      state = step.state;
      events.push(...step.events);
    }
    // 60 L at the race start is no refuel: the practice low is gone.
    expect(ofType(events, "refuel")).toEqual([]);
    expect(ofType(events, "stint_started").map((e) => e.cause)).toEqual([
      "session_start",
    ]);
    // Only race laps in the pace and the leader's clock.
    expect(state.greenLapTimes).toEqual(
      [90, 90, 90].map((t) => expect.closeTo(t, 9)),
    );
    // Car 1 crosses at 90, 180 and 270 s into the race: two lap times.
    expect(state.cars[1]?.lapTimes).toEqual(
      [90, 90].map((t) => expect.closeTo(t, 9)),
    );
    // The lap the change broke is labelled with the race's lap, not practice's.
    expect(laps(events).map(summary)).toEqual([
      { lap: 0, classification: "excluded", reasons: ["session_change"] },
      { lap: 1, classification: "green", reasons: [] },
      { lap: 2, classification: "green", reasons: [] },
      { lap: 3, classification: "green", reasons: [] },
    ]);
    expect(stintFuelPerLap(state)?.liters).toBeCloseTo(3, 9);
    // Options survive the reset.
    expect(state.options.playerCarIdx).toBe(PLAYER);
    // Same result as a tracker that only saw the race, but for the stint ids
    // and the reason the first lap broke.
    const raceOnly = trackLaps(race, { playerCarIdx: PLAYER }).state;
    expect(state.greenLapTimes).toEqual(raceOnly.greenLapTimes);
    expect(state.cars).toEqual(raceOnly.cars);
    expect(state.fuelMin).toEqual(raceOnly.fuelMin);
    expect(state.stintLaps).toEqual(raceOnly.stintLaps);
  });

  it("resets sawNonRacing on a SessionNum change so the new session can use LastLapTime", () => {
    // Session 1 is a formation lap, which sets sawNonRacing. Session 2 is
    // racing from the first frame, as a join after the change. Without the
    // reset, LastLapTime 96 s is ignored for the rest of session 2.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      sessionNum: number,
      player: number,
      leader: number,
      state: number,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionNum: sessionNum,
        SessionState: state,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, false],
      });
    };
    push(0, 1, 0.2, 0.2, 3, -1);
    push(0.1, 1, 0.21, 0.21, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.sawNonRacing).toBe(true);

    // New session, racing. Two player laps give a measured time; the first
    // crossing after the session change has no start. Leader stays short of
    // the line. LastLapTime 96 s is a racing lap from before join.
    const raceStart = 1;
    push(raceStart, 2, 0, 0.4, SDK_STATE_RACING, 96);
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      push(
        raceStart + sample / HZ,
        2,
        (sample % playerLap) / playerLap,
        0.4 + (0.15 * sample) / playerLap,
        SDK_STATE_RACING,
        96,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sawNonRacing).toBe(false);
    expect(raced.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: 96,
      leaderLapTimeSource: "sdk_last_lap",
    });
  });

  it("keeps a session-2 formation observation from invalid frames after the session change", () => {
    // Valid session 1 frame, then session 2 formation with player
    // LapDistPct -1, then the first valid session 2 frame is green and
    // LastLapTime is the 150 s pace lap. The invalid frames must not move
    // session 1's clock, and the pace observation belongs to session 2.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      sessionNum: number,
      player: number,
      leader: number,
      state: number,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionNum: sessionNum,
        SessionState: state,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player < 0 ? 0.2 : player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, false],
      });
    };
    push(0, 1, 0.2, 0.2, SDK_STATE_RACING, 96);
    const session1 = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(session1.state.last).toEqual({ timeS: 0, dist: 0.2, lap: 2 });
    expect(session1.state.sessionNum).toBe(1);

    for (let sample = 1; sample <= 5; sample += 1) {
      push(sample / HZ, 2, -1, 0.2 + sample / 100, 3, -1);
    }
    // Invalid green, and an invalid sample with no SessionState, after
    // formation. sessionNum is still 1, so these must not clear the
    // session-2 observation.
    push(6 / HZ, 2, -1, 0.26, SDK_STATE_RACING, 150);
    frames.push({
      ...(frames[frames.length - 1] as TrackerFrame),
      SessionTime: 7 / HZ,
      SessionState: undefined,
    });
    const duringInvalid = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(duringInvalid.state.last).toEqual({ timeS: 0, dist: 0.2, lap: 2 });
    expect(duringInvalid.state.sessionNum).toBe(1);
    expect(duringInvalid.state.sawNonRacing).toBe(true);

    const greenAt = 8 / HZ;
    push(greenAt, 2, 0, 0, SDK_STATE_RACING, 150);
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      push(
        greenAt + sample / HZ,
        2,
        (sample % playerLap) / playerLap,
        (0.4 * sample) / playerLap,
        SDK_STATE_RACING,
        150,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(2);
    expect(raced.state.sawNonRacing).toBe(true);
    expect(raced.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("does not re-tag a session-2 formation observation from an invalid frame with no SessionNum", () => {
    // Direct TrackerFrame callers may omit SessionNum. After a session-2
    // formation observation, an invalid racing frame and an invalid
    // formation frame with no SessionNum must not retag that observation
    // onto the last valid frame's session. Otherwise the first valid
    // session-2 frame drops it and the 150 s pace LastLapTime is used.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      sessionNum: number | undefined,
      player: number,
      leader: number,
      state: number,
      leaderLastLap: number,
    ) => {
      const next: TrackerFrame = {
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionState: state,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player < 0 ? 0.2 : player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, false],
      };
      if (sessionNum !== undefined) {
        next.SessionNum = sessionNum;
      }
      frames.push(next);
    };
    push(0, 1, 0.2, 0.2, SDK_STATE_RACING, 96);
    for (let sample = 1; sample <= 5; sample += 1) {
      push(sample / HZ, 2, -1, 0.2 + sample / 100, 3, -1);
    }
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBe(2);

    push(6 / HZ, undefined, -1, 0.26, SDK_STATE_RACING, 150);
    push(7 / HZ, undefined, -1, 0.27, 3, 150);
    const duringInvalid = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(duringInvalid.state.sessionNum).toBe(1);
    expect(duringInvalid.state.sawNonRacing).toBe(true);
    expect(duringInvalid.state.sawNonRacingSessionNum).toBe(2);

    const greenAt = 8 / HZ;
    push(greenAt, 2, 0, 0, SDK_STATE_RACING, 150);
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      push(
        greenAt + sample / HZ,
        2,
        (sample % playerLap) / playerLap,
        (0.4 * sample) / playerLap,
        SDK_STATE_RACING,
        150,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(2);
    expect(raced.state.sawNonRacing).toBe(true);
    expect(raced.state.sawNonRacingSessionNum).toBe(2);
    expect(raced.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("keeps an explicit session-0 formation tag when a later invalid frame omits SessionNum", () => {
    // SessionNum 0 is a real session. After that observation, an invalid
    // formation frame with no SessionNum must keep the 0 tag. Using `||`
    // would treat 0 as missing and retag the observation onto session 1.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      sessionNum: number | undefined,
      player: number,
      leader: number,
      state: number,
    ) => {
      const next: TrackerFrame = {
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionState: state,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player < 0 ? 0.2 : player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, 96],
        CarIdxOnPitRoad: [false, false],
      };
      if (sessionNum !== undefined) {
        next.SessionNum = sessionNum;
      }
      frames.push(next);
    };
    push(0, 1, 0.2, 0.2, SDK_STATE_RACING);
    push(0.1, 0, -1, 0.21, 3);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.sessionNum).toBe(1);
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBe(0);

    push(0.2, undefined, -1, 0.22, 3);
    const kept = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(kept.state.sessionNum).toBe(1);
    expect(kept.state.sawNonRacing).toBe(true);
    expect(kept.state.sawNonRacingSessionNum).toBe(0);
  });

  it("tags an invalid formation frame with no SessionNum onto the last valid session", () => {
    // Nothing is pending, so a missing SessionNum falls back to the last
    // valid frame's session. Dropping that fallback would record null.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      sessionNum: number | undefined,
      player: number,
      leader: number,
      state: number,
    ) => {
      const next: TrackerFrame = {
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionState: state,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player < 0 ? 0.2 : player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, 96],
        CarIdxOnPitRoad: [false, false],
      };
      if (sessionNum !== undefined) {
        next.SessionNum = sessionNum;
      }
      frames.push(next);
    };
    push(0, 1, 0.2, 0.2, SDK_STATE_RACING);
    const started = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(started.state.sawNonRacing).toBe(false);
    expect(started.state.sessionNum).toBe(1);

    push(0.1, undefined, -1, 0.21, 3);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.sessionNum).toBe(1);
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBe(1);
  });

  it("drops a pre-start session-1 formation observation on a racing join of session 2", () => {
    // Invalid session-1 formation never sets started. The first valid frame
    // is a racing join of session 2, so session_change does not run. Session
    // 2 must still use LastLapTime 96 s, matching v2.
    const frames: TrackerFrame[] = [];
    const push = (
      timeS: number,
      sessionNum: number,
      player: number,
      leader: number,
      state: number,
      leaderLastLap: number,
    ) => {
      frames.push({
        SessionTime: timeS,
        Lap: 2,
        LapDistPct: player,
        FuelLevel: 40 - timeS / 30,
        SessionNum: sessionNum,
        SessionState: state,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 3600 - timeS,
        OnPitRoad: false,
        CarIdxLapDistPct: [player < 0 ? 0.2 : player, leader],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, leaderLastLap],
        CarIdxOnPitRoad: [false, false],
      });
    };
    push(0, 1, -1, 0.2, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.started).toBe(false);
    expect(formed.state.sawNonRacing).toBe(true);

    const raceStart = 1;
    push(raceStart, 2, 0, 0.4, SDK_STATE_RACING, 96);
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      push(
        raceStart + sample / HZ,
        2,
        (sample % playerLap) / playerLap,
        0.4 + (0.15 * sample) / playerLap,
        SDK_STATE_RACING,
        96,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(2);
    expect(raced.state.sawNonRacing).toBe(false);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: 96,
      leaderLapTimeSource: "sdk_last_lap",
    });
  });

  it("keeps a tagged formation observation when later frames omit SessionNum", () => {
    // EVA-113: invalid formation with SessionNum 2, then invalid formation
    // with no SessionNum, then valid racing frames with no SessionNum.
    // Before #79 the observation stayed and lapsLeft was
    // unknown_leader_lap_time. After #79 the tag 2 !== null drop used the
    // 150 s pace LastLapTime. A missing SessionNum is not a different
    // session.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 2, -1, 0.2, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.started).toBe(false);
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBe(2);

    pushFormationFrame(frames, 1 / HZ, undefined, -1, 0.21, 3, -1);
    const untaggedInvalid = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(untaggedInvalid.state.sawNonRacing).toBe(true);
    expect(untaggedInvalid.state.sawNonRacingSessionNum).toBe(2);

    const greenAt = 2 / HZ;
    pushRacingLaps(frames, greenAt, undefined, 150);
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sawNonRacing).toBe(true);
    expect(raced.state.sawNonRacingSessionNum).toBe(2);
    expect(raced.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("keeps an untagged formation observation when later valid frames carry SessionNum", () => {
    // Reverse mix of the EVA-113 sequence, and the order #79 already
    // kept when invalid frames omitted SessionNum before tagged valid
    // frames. A null tag is not a different session from SessionNum 2.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, undefined, -1, 0.2, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.started).toBe(false);
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBeNull();

    const greenAt = 1 / HZ;
    pushRacingLaps(frames, greenAt, 2, 150);
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(2);
    expect(raced.state.sawNonRacing).toBe(true);
    expect(raced.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("does not treat a missing SessionNum as a session change after a tagged start", () => {
    // Direct callers can omit SessionNum. After a tagged formation start,
    // an untagged valid racing frame must keep the observation and must
    // not reset the session. A later tagged frame of another session
    // still drops the observation.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 2, 0.2, 0.2, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.started).toBe(true);
    expect(formed.state.sessionNum).toBe(2);
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBe(2);

    pushFormationFrame(
      frames,
      0.1,
      undefined,
      0.21,
      0.21,
      SDK_STATE_RACING,
      150,
    );
    const untagged = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(untagged.state.sessionNum).toBe(2);
    expect(untagged.state.sawNonRacing).toBe(true);
    expect(untagged.state.sawNonRacingSessionNum).toBe(2);
    expect(untagged.state.lap.reasons).not.toContain("session_change");

    const greenAt = 0.2;
    pushRacingLaps(frames, greenAt, undefined, 150);
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sawNonRacing).toBe(true);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });

    const nextSessionAt = greenAt + (60 * HZ * 2 + 1) / HZ;
    pushFormationFrame(frames, nextSessionAt, 3, 0, 0.4, SDK_STATE_RACING, 96);
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      pushFormationFrame(
        frames,
        nextSessionAt + sample / HZ,
        3,
        (sample % playerLap) / playerLap,
        0.4 + (0.15 * sample) / playerLap,
        SDK_STATE_RACING,
        96,
      );
    }
    const nextSession = trackLaps(frames, { playerCarIdx: PLAYER });
    const nextLast = frames[frames.length - 1] as TrackerFrame;
    expect(nextSession.state.sessionNum).toBe(3);
    expect(nextSession.state.sawNonRacing).toBe(false);
    expect(lapsLeft(nextSession.state, nextLast)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: 96,
      leaderLapTimeSource: "sdk_last_lap",
    });
  });

  it("does not treat the first tagged SessionNum as a session change after an untagged start", () => {
    // Reverse of the started mixed-tag case: formation with no SessionNum,
    // then valid racing frames with SessionNum 2. The first known tag is
    // not a different session, so the pace observation stays.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, undefined, 0.2, 0.2, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.started).toBe(true);
    expect(formed.state.sessionNum).toBeNull();
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBeNull();

    const greenAt = 0.1;
    pushFormationFrame(frames, greenAt, 2, 0.21, 0.21, SDK_STATE_RACING, 150);
    const firstTagged = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(firstTagged.state.sessionNum).toBe(2);
    expect(firstTagged.state.sawNonRacing).toBe(true);
    expect(firstTagged.state.lap.reasons).not.toContain("session_change");

    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      pushFormationFrame(
        frames,
        greenAt + sample / HZ,
        2,
        (sample % playerLap) / playerLap,
        (0.4 * sample) / playerLap,
        SDK_STATE_RACING,
        150,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sawNonRacing).toBe(true);
    expect(raced.state.sawNonRacingSessionNum).toBe(2);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("keeps a session-2 formation observation when the next valid frame omits SessionNum", () => {
    // Last valid session is 1, then invalid session-2 formation. The next
    // valid frame omits SessionNum. Comparing the tag 2 with the preserved
    // session 1 would drop the observation and use the 150 s pace lap.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 1, 0.2, 0.2, SDK_STATE_RACING, 96);
    pushFormationFrame(frames, 0.1, 2, -1, 0.21, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.sessionNum).toBe(1);
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBe(2);

    const greenAt = 0.2;
    pushFormationFrame(
      frames,
      greenAt,
      undefined,
      0.22,
      0.22,
      SDK_STATE_RACING,
      150,
    );
    const untagged = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(untagged.state.sawNonRacing).toBe(true);
    expect(untagged.state.sawNonRacingSessionNum).toBe(2);
    expect(untagged.state.lap.reasons).not.toContain("session_change");

    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      pushFormationFrame(
        frames,
        greenAt + sample / HZ,
        undefined,
        (sample % playerLap) / playerLap,
        (0.4 * sample) / playerLap,
        SDK_STATE_RACING,
        150,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sawNonRacing).toBe(true);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("drops a kept mixed-tag formation observation on a later different SessionNum", () => {
    // After the EVA-113 sequence the observation is still tagged 2 while
    // valid frames omitted SessionNum. The first valid frame of session 3
    // must drop that observation so LastLapTime 96 s can be used.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 2, -1, 0.2, 3, -1);
    pushFormationFrame(frames, 1 / HZ, undefined, -1, 0.21, 3, -1);
    pushFormationFrame(
      frames,
      2 / HZ,
      undefined,
      0.22,
      0.22,
      SDK_STATE_RACING,
      150,
    );
    const mixed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(mixed.state.started).toBe(true);
    expect(mixed.state.sawNonRacing).toBe(true);
    expect(mixed.state.sawNonRacingSessionNum).toBe(2);

    const raceStart = 1;
    pushFormationFrame(frames, raceStart, 3, 0, 0.4, SDK_STATE_RACING, 96);
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      pushFormationFrame(
        frames,
        raceStart + sample / HZ,
        3,
        (sample % playerLap) / playerLap,
        0.4 + (0.15 * sample) / playerLap,
        SDK_STATE_RACING,
        96,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(3);
    expect(raced.state.sawNonRacing).toBe(false);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: 96,
      leaderLapTimeSource: "sdk_last_lap",
    });
  });

  it("keeps a session-2 formation tag when a later valid formation frame omits SessionNum", () => {
    // Valid session 1, invalid session-2 formation, then a valid formation
    // frame with no SessionNum. Tagging that frame with the preserved last
    // valid session would retag 2 to 1. Explicit session-2 racing would
    // then drop the observation and use the 150 s pace LastLapTime.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 1, 0.2, 0.2, SDK_STATE_RACING, 96);
    pushFormationFrame(frames, 0.1, 2, -1, 0.21, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.sessionNum).toBe(1);
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBe(2);

    pushFormationFrame(frames, 0.2, undefined, 0.22, 0.22, 3, -1);
    const untaggedFormation = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(untaggedFormation.state.sawNonRacing).toBe(true);
    expect(untaggedFormation.state.sawNonRacingSessionNum).toBe(2);

    const greenAt = 0.3;
    pushRacingLaps(frames, greenAt, 2, 150);
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(2);
    expect(raced.state.sawNonRacing).toBe(true);
    expect(raced.state.sawNonRacingSessionNum).toBe(2);
    expect(raced.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("keeps a session-2 formation observation when session 1 resumes after an untagged valid formation", () => {
    // Same prefix as the retained-tag case, then session 1 racing resumes.
    // The tracker had already started, so v2 keeps the formation
    // observation and lapsLeft stays unknown_leader_lap_time.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 1, 0.2, 0.2, SDK_STATE_RACING, 96);
    pushFormationFrame(frames, 0.1, 2, -1, 0.21, 3, -1);
    pushFormationFrame(frames, 0.2, undefined, 0.22, 0.22, 3, -1);
    const untaggedFormation = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(untaggedFormation.state.sawNonRacing).toBe(true);
    expect(untaggedFormation.state.sawNonRacingSessionNum).toBe(2);

    const raceStart = 1;
    pushFormationFrame(frames, raceStart, 1, 0, 0.4, SDK_STATE_RACING, 96);
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      pushFormationFrame(
        frames,
        raceStart + sample / HZ,
        1,
        (sample % playerLap) / playerLap,
        0.4 + (0.15 * sample) / playerLap,
        SDK_STATE_RACING,
        96,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(1);
    expect(raced.state.sawNonRacing).toBe(true);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it.each([3, 0])(
    "keeps a started session-2 formation observation after an invalid session-%s formation",
    (interveningSession) => {
      // (a) valid s2 formation starts the tracker, then an invalid
      // formation retags the observation. Returning to valid s2 racing
      // must keep the observation, including when the invalid tag is 0.
      const frames: TrackerFrame[] = [];
      pushFormationFrame(frames, 0, 2, 0.2, 0.2, 3, -1);
      const started = trackLaps(frames, { playerCarIdx: PLAYER });
      expect(started.state.started).toBe(true);
      expect(started.state.sawNonRacing).toBe(true);
      expect(started.state.sawNonRacingSessionNum).toBe(2);

      pushFormationFrame(frames, 0.1, interveningSession, -1, 0.21, 3, -1);
      const retagged = trackLaps(frames, { playerCarIdx: PLAYER });
      expect(retagged.state.sawNonRacing).toBe(true);
      expect(retagged.state.sawNonRacingSessionNum).toBe(interveningSession);

      const greenAt = 0.2;
      pushRacingLaps(frames, greenAt, 2, 150);
      const raced = trackLaps(frames, { playerCarIdx: PLAYER });
      const last = frames[frames.length - 1] as TrackerFrame;
      expect(raced.state.sessionNum).toBe(2);
      expect(raced.state.sawNonRacing).toBe(true);
      expect(raced.state.cars[1]?.lapTimes).toEqual([]);
      expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
      expect(lapsLeft(raced.state, last)).toEqual({
        status: "unknown",
        reasons: ["unknown_leader_lap_time"],
      });
    },
  );

  it("keeps a started session-2 formation observation when session 3 racing follows an invalid retag", () => {
    // (b) continue (a) with valid s3 racing. v2 keeps the observation
    // because the tracker had started, even though the invalid frame
    // retagged it.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 2, 0.2, 0.2, 3, -1);
    pushFormationFrame(frames, 0.1, 3, -1, 0.21, 3, -1);
    const greenAt = 0.2;
    pushRacingLaps(frames, greenAt, 2, 150);
    const afterReturn = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(afterReturn.state.sessionNum).toBe(2);
    expect(afterReturn.state.sawNonRacing).toBe(true);

    const session3At = greenAt + (60 * HZ * 2 + 1) / HZ;
    pushFormationFrame(frames, session3At, 3, 0, 0.4, SDK_STATE_RACING, 150);
    const playerLap = 60 * HZ;
    for (let sample = 1; sample <= playerLap * 2; sample += 1) {
      pushFormationFrame(
        frames,
        session3At + sample / HZ,
        3,
        (sample % playerLap) / playerLap,
        0.4 + (0.15 * sample) / playerLap,
        SDK_STATE_RACING,
        150,
      );
    }
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(3);
    expect(raced.state.sawNonRacing).toBe(true);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("keeps a session-1 formation observation after an invalid session-2 formation", () => {
    // (c) valid s1 racing, valid s1 formation, invalid s2 formation, then
    // valid s1 racing. The tracker had started, so v2 keeps the
    // observation and lapsLeft stays unknown_leader_lap_time.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 1, 0.2, 0.2, SDK_STATE_RACING, 96);
    const racing = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(racing.state.started).toBe(true);
    expect(racing.state.sessionNum).toBe(1);

    pushFormationFrame(frames, 0.1, 1, 0.21, 0.21, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBe(1);

    pushFormationFrame(frames, 0.2, 2, -1, 0.22, 3, -1);
    const retagged = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(retagged.state.sawNonRacing).toBe(true);
    expect(retagged.state.sawNonRacingSessionNum).toBe(2);

    const greenAt = 0.3;
    pushRacingLaps(frames, greenAt, 1, 96);
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(1);
    expect(raced.state.sawNonRacing).toBe(true);
    expect(playerLapTimeS(raced.state)).toBeCloseTo(60, 9);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  const pushTimedRacing = (
    frames: TrackerFrame[],
    opts: {
      startS: number;
      durationS: number;
      lapTimeS: number;
      sessionNum?: number;
      remainAt: (timeS: number) => number;
      lastLapS: number;
      phaseS?: number;
    },
  ) => {
    const samples = Math.round(opts.durationS * HZ);
    const phaseS = opts.phaseS ?? 0;
    for (let sample = 0; sample <= samples; sample += 1) {
      const timeS = opts.startS + sample / HZ;
      const traveled = (phaseS + sample / HZ) / opts.lapTimeS;
      const dist = traveled % 1;
      const next: TrackerFrame = {
        SessionTime: timeS,
        Lap: 1 + Math.floor(traveled),
        LapDistPct: dist,
        FuelLevel: 50 - frames.length / HZ / 30,
        SessionState: SDK_STATE_RACING,
        SessionFlags: GREEN_FLAGS,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: opts.remainAt(timeS),
        OnPitRoad: false,
        CarIdxLapDistPct: [dist, dist],
        CarIdxPosition: [2, 1],
        CarIdxLastLapTime: [-1, opts.lastLapS],
        CarIdxOnPitRoad: [false, false],
      };
      if (opts.sessionNum !== undefined) {
        next.SessionNum = opts.sessionNum;
      }
      frames.push(next);
    }
  };

  it("resets lapsLeft when untagged frames are followed by a tagged clock reset", () => {
    // EVA-126: about 60 s with no SessionNum and 12 s laps, then SessionNum
    // 2 with SessionTime reset to 0, 8 s laps and SessionTimeRemain 600.
    // Without a session_change the 12 s laps carry over: at +3 s timed 51
    // laps, at +30 s 49 laps. After the reset, +3 s is unknown and +30 s
    // is 72 laps on the 8 s pace.
    const frames: TrackerFrame[] = [];
    pushTimedRacing(frames, {
      startS: 0,
      durationS: 60,
      lapTimeS: 12,
      remainAt: (timeS) => 3600 - timeS,
      lastLapS: 12,
    });
    const before = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(before.state.sessionNum).toBeNull();
    expect(playerLapTimeS(before.state)).toBeCloseTo(12, 9);

    pushTimedRacing(frames, {
      startS: 0,
      durationS: 3,
      lapTimeS: 8,
      sessionNum: 2,
      remainAt: (timeS) => 600 - timeS,
      lastLapS: 8,
    });
    const early = trackLaps(frames, { playerCarIdx: PLAYER });
    const earlyLast = frames[frames.length - 1] as TrackerFrame;
    expect(early.state.lap.reasons).toContain("session_change");
    expect(early.state.sessionNum).toBe(2);
    expect(early.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(early.state)).toBeNull();
    expect(lapsLeft(early.state, earlyLast)).toEqual({
      status: "unknown",
      reasons: ["unknown_player_lap_time"],
    });

    const laterFrames: TrackerFrame[] = [];
    pushTimedRacing(laterFrames, {
      startS: 0,
      durationS: 60,
      lapTimeS: 12,
      remainAt: (timeS) => 3600 - timeS,
      lastLapS: 12,
    });
    pushTimedRacing(laterFrames, {
      startS: 0,
      durationS: 30,
      lapTimeS: 8,
      sessionNum: 2,
      remainAt: (timeS) => 600 - timeS,
      lastLapS: 8,
    });
    const later = trackLaps(laterFrames, { playerCarIdx: PLAYER });
    const laterLast = laterFrames[laterFrames.length - 1] as TrackerFrame;
    expect(playerLapTimeS(later.state)).toBeCloseTo(8, 9);
    expect(later.state.cars[1]?.lapTimes).toEqual(
      [8, 8].map((t) => expect.closeTo(t, 9)),
    );
    expect(lapsLeft(later.state, laterLast)).toMatchObject({
      status: "ok",
      kind: "timed",
      lapsRemaining: 72,
      leaderLapTimeS: 8,
      playerLapTimeS: 8,
    });
  });

  it("resets lapsLeft when tagged frames are followed by an untagged clock reset", () => {
    // Reverse of the mixed-tag clock reset: SessionNum 1, then untagged
    // frames with SessionTime back at 0. The old 12 s laps must not carry.
    const frames: TrackerFrame[] = [];
    pushTimedRacing(frames, {
      startS: 0,
      durationS: 60,
      lapTimeS: 12,
      sessionNum: 1,
      remainAt: (timeS) => 3600 - timeS,
      lastLapS: 12,
    });
    const before = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(before.state.sessionNum).toBe(1);
    expect(playerLapTimeS(before.state)).toBeCloseTo(12, 9);

    pushTimedRacing(frames, {
      startS: 0,
      durationS: 3,
      lapTimeS: 8,
      remainAt: (timeS) => 600 - timeS,
      lastLapS: 8,
    });
    const early = trackLaps(frames, { playerCarIdx: PLAYER });
    const earlyLast = frames[frames.length - 1] as TrackerFrame;
    expect(early.state.lap.reasons).toContain("session_change");
    expect(early.state.sessionNum).toBeNull();
    expect(early.state.cars[1]?.lapTimes).toEqual([]);
    expect(playerLapTimeS(early.state)).toBeNull();
    expect(lapsLeft(early.state, earlyLast)).toEqual({
      status: "unknown",
      reasons: ["unknown_player_lap_time"],
    });

    const laterFrames: TrackerFrame[] = [];
    pushTimedRacing(laterFrames, {
      startS: 0,
      durationS: 60,
      lapTimeS: 12,
      sessionNum: 1,
      remainAt: (timeS) => 3600 - timeS,
      lastLapS: 12,
    });
    pushTimedRacing(laterFrames, {
      startS: 0,
      durationS: 30,
      lapTimeS: 8,
      remainAt: (timeS) => 600 - timeS,
      lastLapS: 8,
    });
    const later = trackLaps(laterFrames, { playerCarIdx: PLAYER });
    const laterLast = laterFrames[laterFrames.length - 1] as TrackerFrame;
    expect(playerLapTimeS(later.state)).toBeCloseTo(8, 9);
    expect(later.state.cars[1]?.lapTimes).toEqual(
      [8, 8].map((t) => expect.closeTo(t, 9)),
    );
    expect(lapsLeft(later.state, laterLast)).toMatchObject({
      status: "ok",
      kind: "timed",
      lapsRemaining: 72,
      leaderLapTimeS: 8,
      playerLapTimeS: 8,
    });
  });

  it("does not use a pace LastLapTime after an untagged formation clock reset", () => {
    // MCP on EVA-126: valid session 1 racing, then an untagged formation
    // frame whose clock reset. session_change must not keep session 1 as
    // the new session tag. Tagging that formation 1 would drop it when
    // session 2 racing arrives, and the 150 s pace LastLapTime would be
    // used. The observation belongs to the unknown new session.
    const frames: TrackerFrame[] = [];
    pushFormationFrame(frames, 0, 1, 0.2, 0.2, SDK_STATE_RACING, 96);
    pushFormationFrame(frames, 0.1, 1, 0.21, 0.21, SDK_STATE_RACING, 96);
    const racing = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(racing.state.started).toBe(true);
    expect(racing.state.sessionNum).toBe(1);
    expect(racing.state.sawNonRacing).toBe(false);

    pushFormationFrame(frames, 0, undefined, 0.22, 0.22, 3, -1);
    const formed = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(formed.state.lap.reasons).toContain("session_change");
    expect(formed.state.sessionNum).toBeNull();
    expect(formed.state.sawNonRacing).toBe(true);
    expect(formed.state.sawNonRacingSessionNum).toBeNull();

    const greenAt = 0.1;
    pushRacingLaps(frames, greenAt, 2, 150);
    const raced = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(raced.state.sessionNum).toBe(2);
    expect(raced.state.sawNonRacing).toBe(true);
    expect(raced.state.sawNonRacingSessionNum).toBe(2);
    expect(lapsLeft(raced.state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time"],
    });
  });

  it("does not treat mixed SessionNum tagging as a session change while the clock runs", () => {
    // A running clock across tagged and untagged frames is one session.
    // Clearing lap times here would make lapsLeft unknown after the mix.
    const untaggedThenTagged: TrackerFrame[] = [];
    pushTimedRacing(untaggedThenTagged, {
      startS: 0,
      durationS: 60,
      lapTimeS: 12,
      remainAt: (timeS) => 3600 - timeS,
      lastLapS: 12,
    });
    pushTimedRacing(untaggedThenTagged, {
      startS: 60 + 1 / HZ,
      durationS: 12,
      lapTimeS: 12,
      sessionNum: 2,
      remainAt: (timeS) => 3600 - timeS,
      lastLapS: 12,
      phaseS: 1 / HZ,
    });
    const tagged = trackLaps(untaggedThenTagged, { playerCarIdx: PLAYER });
    const taggedLast = untaggedThenTagged[
      untaggedThenTagged.length - 1
    ] as TrackerFrame;
    expect(tagged.state.lap.reasons).not.toContain("session_change");
    expect(tagged.state.sessionNum).toBe(2);
    expect(playerLapTimeS(tagged.state)).toBeCloseTo(12, 9);
    expect(lapsLeft(tagged.state, taggedLast)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: 12,
      playerLapTimeS: 12,
    });

    const taggedThenUntagged: TrackerFrame[] = [];
    pushTimedRacing(taggedThenUntagged, {
      startS: 0,
      durationS: 60,
      lapTimeS: 12,
      sessionNum: 1,
      remainAt: (timeS) => 3600 - timeS,
      lastLapS: 12,
    });
    pushTimedRacing(taggedThenUntagged, {
      startS: 60 + 1 / HZ,
      durationS: 12,
      lapTimeS: 12,
      remainAt: (timeS) => 3600 - timeS,
      lastLapS: 12,
      phaseS: 1 / HZ,
    });
    const untagged = trackLaps(taggedThenUntagged, { playerCarIdx: PLAYER });
    const untaggedLast = taggedThenUntagged[
      taggedThenUntagged.length - 1
    ] as TrackerFrame;
    expect(untagged.state.lap.reasons).not.toContain("session_change");
    expect(untagged.state.sessionNum).toBe(1);
    expect(playerLapTimeS(untagged.state)).toBeCloseTo(12, 9);
    expect(lapsLeft(untagged.state, untaggedLast)).toMatchObject({
      status: "ok",
      kind: "timed",
      leaderLapTimeS: 12,
      playerLapTimeS: 12,
    });
  });

  it("a race that starts on pit road has no fuel median from practice", () => {
    const { practice, race } = practiceThenRace({
      OnPitRoad: true,
      PlayerCarInPitStall: true,
    });
    const tracked = trackLaps([...practice, race[0] as TrackerFrame], {
      playerCarIdx: PLAYER,
    });
    expect(tracked.state.stint).toBeNull();
    expect(stintFuelPerLap(tracked.state)).toBeNull();
    expect(playerLapTimeS(tracked.state)).toBeNull();
    expect(tracked.state.refuel).toBeNull();
  });
});

describe("pace laps and SessionState (EVA-73)", () => {
  it("without SessionState the pace lap still counts, as before", () => {
    // A 150 s, 1.0 L pace lap with no SessionState and no flag bits: nothing
    // tells it apart, so it is green, as before EVA-73.
    const drive = new Drive({ lap: 0, dist: 0.5, fuel: 60 });
    drive.lap_(150, 1).lap_(150, 1).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const frames = drive.frames;
    const out = laps(trackLaps(frames).events);
    expect(out[1]).toMatchObject({ lap: 1, classification: "green" });
    expect(out[1]?.fuelUsedLiters).toBeCloseTo(1, 9);
  });

  it("practice and qualifying run under SessionState racing, so their laps stay green", () => {
    // iRacing shows SessionState 4 (racing) for the whole of a practice or
    // qualifying session once it is under way. Assumed from the SDK header;
    // to confirm against a real capture (EVA-63).
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 40 }, () => ({
      SessionNum: 0,
      SessionState: SDK_STATE_RACING,
    }));
    drive.lap_(90, 2.4).lap_(90, 2.4).lap_(90, 2.4);
    const { state, events } = trackLaps(drive.frames);
    expect(laps(events).map((lap) => lap.classification)).toEqual([
      "excluded",
      "green",
      "green",
    ]);
    expect(stintFuelPerLap(state)?.laps).toBe(2);
  });

  it("one frame below racing in the lap is enough to exclude it; checkered is not", () => {
    const frame = (
      timeS: number,
      dist: number,
      state: number,
      lap = 3,
    ): TrackerFrame => ({
      SessionTime: timeS,
      Lap: lap,
      LapDistPct: dist,
      FuelLevel: 30 - timeS * 0.01,
      OnPitRoad: false,
      SessionState: state,
    });
    const steps = (states: readonly number[]) => {
      // 0.97 -> line -> 20 samples of 0.04 -> line.
      const frames = [frame(0, 0.97, SDK_STATE_RACING)];
      frames.push(frame(0.5, 0.01, SDK_STATE_RACING, 4));
      for (let i = 1; i <= 24; i += 1) {
        frames.push(
          frame(
            0.5 + i * 0.5,
            0.01 + i * 0.04,
            states[i % states.length] ?? 4,
            4,
          ),
        );
      }
      frames.push(frame(13, 0.01, SDK_STATE_RACING, 5));
      return laps(trackLaps(frames).events).map((lap) => lap.reasons);
    };
    expect(steps([4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 2])).toEqual([
      ["joined_mid_lap"],
      ["not_racing"],
    ]);
    expect(steps([4, 5])).toEqual([["joined_mid_lap"], []]);
  });
});

describe("pit status gaps (EVA-69)", () => {
  const frame = (
    timeS: number,
    dist: number,
    onPit: boolean | undefined,
  ): TrackerFrame => ({
    SessionTime: timeS,
    Lap: 3,
    LapDistPct: dist,
    FuelLevel: 30,
    ...(onPit === undefined ? {} : { OnPitRoad: onPit }),
  });

  it("one unknown pit-status frame does not lose the pit exit", () => {
    const tracked = trackLaps([
      frame(0, 0.1, false),
      frame(0.5, 0.11, true),
      frame(1, 0.12, true),
      frame(1.5, 0.13, undefined),
      frame(2, 0.14, false),
    ]);
    expect(tracked.events.map((e) => e.type)).toEqual([
      "stint_started",
      "pit_entry",
      "stint_ended",
      "pit_exit",
      "stint_started",
    ]);
    expect(tracked.state.stint).toBe(2);
    expect(tracked.state.onPitRoad).toBe(false);
  });

  it("one unknown frame on track does not make a second pit entry", () => {
    const tracked = trackLaps([
      frame(0, 0.1, false),
      frame(0.5, 0.11, true),
      frame(1, 0.12, undefined),
      frame(1.5, 0.13, true),
    ]);
    expect(ofType(tracked.events, "pit_entry")).toHaveLength(1);
    // The unknown sample still keeps the lap out of the median.
    expect(tracked.state.lap.reasons).toContain("pit_unknown");
  });
});

describe("reconnect gaps (EVA-82)", () => {
  const worn = {
    LFwearL: 0.82,
    LFwearM: 0.81,
    LFwearR: 0.8,
    RFwearL: 0.82,
    RFwearM: 0.81,
    RFwearR: 0.8,
    LRwearL: 0.84,
    LRwearM: 0.83,
    LRwearR: 0.82,
    RRwearL: 0.84,
    RRwearM: 0.83,
    RRwearR: 0.82,
  };
  const fresh = {
    LFwearL: 0.99,
    LFwearM: 0.98,
    LFwearR: 0.97,
    RFwearL: 0.99,
    RFwearM: 0.98,
    RFwearR: 0.97,
    LRwearL: 1,
    LRwearM: 0.99,
    LRwearR: 0.98,
    RRwearL: 1,
    RRwearM: 0.99,
    RRwearR: 0.98,
  };

  function withWear(
    frames: TrackerFrame[],
    wear: typeof worn | typeof newSet,
  ): TrackerFrame[] {
    return frames.map((frame) => ({ ...frame, ...wear }));
  }

  const newSet = {
    LFwearL: 1,
    LFwearM: 1,
    LFwearR: 1,
    RFwearL: 1,
    RFwearM: 1,
    RFwearR: 1,
    LRwearL: 1,
    LRwearM: 1,
    LRwearR: 1,
    RRwearL: 1,
    RRwearM: 1,
    RRwearR: 1,
  };

  it("a tyre change during a gap starts a new stint and clears the median", () => {
    // Wear is a stall reading, frozen on track. First stint stays at 1.0.
    // After a stop hidden in the gap the stall now reads 0.80: a drop, not
    // a rise. The old 2.4 L median must not carry on.
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, newSet);
    const last = before[before.length - 1] as TrackerFrame;
    const tracked = trackLaps(
      [
        ...before,
        {
          ...last,
          SessionTime: last.SessionTime + 30,
          LapDistPct: last.LapDistPct + 0.01,
          FuelLevel: last.FuelLevel - 0.05,
          ...worn,
        },
      ],
      { playerCarIdx: PLAYER },
    );
    expect(ofType(tracked.events, "stint_ended").at(-1)).toMatchObject({
      stint: 1,
      cause: "missed_stop",
    });
    expect(ofType(tracked.events, "stint_started").at(-1)).toMatchObject({
      stint: 2,
      cause: "missed_stop",
    });
    expect(tracked.state.stint).toBe(2);
    expect(stintFuelPerLap(tracked.state)).toBeNull();
  });

  it("a new set that still reads 1.0 after the gap is not detected", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, newSet);
    const last = before[before.length - 1] as TrackerFrame;
    const tracked = trackLaps(
      [
        ...before,
        {
          ...last,
          SessionTime: last.SessionTime + 30,
          LapDistPct: last.LapDistPct + 0.01,
          FuelLevel: last.FuelLevel - 0.05,
        },
      ],
      { playerCarIdx: PLAYER },
    );
    expect(tracked.state.stint).toBe(1);
    expect(stintFuelPerLap(tracked.state)?.liters).toBeCloseTo(2.4, 9);
  });

  it("a worn channel missing on reconnect is not a tyre change", () => {
    // LFwearR is the unique minimum. If a missing channel were treated as a
    // rise in the remaining minimum, this reconnect would look like a stop.
    const uniqueMin = { ...worn, LFwearR: 0.7 };
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, uniqueMin);
    const last = before[before.length - 1] as TrackerFrame;
    const reconnect: TrackerFrame = {
      ...last,
      SessionTime: last.SessionTime + 30,
      LapDistPct: last.LapDistPct + 0.01,
      FuelLevel: last.FuelLevel - 0.05,
    };
    delete reconnect.LFwearR;
    expect(reconnect.LFwearR).toBeUndefined();
    expect("LFwearR" in reconnect).toBe(false);
    const tracked = trackLaps([...before, reconnect], { playerCarIdx: PLAYER });
    expect(ofType(tracked.events, "stint_ended")).toEqual([]);
    expect(tracked.state.stint).toBe(1);
    expect(stintFuelPerLap(tracked.state)?.liters).toBeCloseTo(2.4, 9);
  });

  it("a gap with the same tyres and fuel keeps the stint median", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const last = before[before.length - 1] as TrackerFrame;
    const tracked = trackLaps(
      [
        ...before,
        {
          ...last,
          SessionTime: last.SessionTime + 30,
          LapDistPct: last.LapDistPct + 0.01,
          FuelLevel: last.FuelLevel - 0.05,
        },
      ],
      { playerCarIdx: PLAYER },
    );
    expect(ofType(tracked.events, "stint_ended")).toEqual([]);
    expect(tracked.state.stint).toBe(1);
    expect(stintFuelPerLap(tracked.state)?.liters).toBeCloseTo(2.4, 9);
  });

  it("a fuel jump across a gap still starts a new stint", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const last = before[before.length - 1] as TrackerFrame;
    const tracked = trackLaps(
      [
        ...before,
        {
          ...last,
          SessionTime: last.SessionTime + 30,
          LapDistPct: last.LapDistPct + 0.01,
          FuelLevel: last.FuelLevel + 20,
        },
      ],
      { playerCarIdx: PLAYER },
    );
    expect(ofType(tracked.events, "stint_started").map((e) => e.cause)).toEqual(
      ["session_start", "refuel"],
    );
    expect(tracked.state.stint).toBe(2);
    expect(stintFuelPerLap(tracked.state)).toBeNull();
  });

  it("tyres and fuel both changing in the gap start only one new stint", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const last = before[before.length - 1] as TrackerFrame;
    const tracked = trackLaps(
      [
        ...before,
        {
          ...last,
          SessionTime: last.SessionTime + 30,
          LapDistPct: last.LapDistPct + 0.01,
          FuelLevel: last.FuelLevel + 20,
          ...fresh,
        },
      ],
      { playerCarIdx: PLAYER },
    );
    expect(ofType(tracked.events, "stint_started")).toHaveLength(2);
    expect(tracked.state.stint).toBe(2);
  });

  it("an invalid frame before the gap still lets a wear change start a new stint", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, newSet);
    const last = before[before.length - 1] as TrackerFrame;
    const tracked = trackLaps(
      [
        ...before,
        { ...last, SessionTime: last.SessionTime + 0.1, FuelLevel: Number.NaN },
        {
          ...last,
          SessionTime: last.SessionTime + 30,
          LapDistPct: last.LapDistPct + 0.01,
          FuelLevel: last.FuelLevel - 0.05,
          ...worn,
        },
      ],
      { playerCarIdx: PLAYER },
    );
    expect(tracked.state.stint).toBe(2);
    expect(stintFuelPerLap(tracked.state)).toBeNull();
  });

  const flagged = (
    timeS: number,
    dist: number,
    extra: Partial<TrackerFrame> = {},
  ): TrackerFrame => ({
    SessionTime: timeS,
    Lap: 9,
    LapDistPct: dist,
    FuelLevel: 3.5,
    SessionNum: 2,
    SessionState: 4,
    SessionFlags: GREEN_FLAGS,
    SessionLapsRemainEx: 1,
    OnPitRoad: false,
    CarIdxPosition: [2, 1],
    ...extra,
  });
  const checkered = { SessionFlags: GREEN_FLAGS | CHECKERED_FLAG };

  it("finished becomes true on reconnect after the player crossed under the flag", () => {
    const frames = [
      flagged(0, 0.9),
      flagged(0.5, 0.92, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(30, 0.02, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 10,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(lapsLeft(state, last)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 0,
      finished: true,
    });
  });

  it("finished stays false when the reconnect frame is still short of the line", () => {
    const frames = [
      flagged(0, 0.9),
      flagged(0.5, 0.92, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(30, 0.95, { ...checkered, SessionLapsRemainEx: 0 }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
  });

  it("a same-Lap jump across the line under the flag does not finish the player", () => {
    const frames = [
      flagged(0, 0.9),
      flagged(0.5, 0.92, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(30, 0.25, { ...checkered, SessionLapsRemainEx: 0 }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
  });

  it("a tow to the pits during the gap does not finish the player", () => {
    const frames = [
      flagged(0, 0.8),
      flagged(0.5, 0.82, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(30, 0.05, {
        ...checkered,
        SessionLapsRemainEx: 0,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        PlayerCarTowTime: 20,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(
      lapsLeft(state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a stall reconnect after the flag does not finish when Lap advanced", () => {
    // Probe: leader takes the flag while the player is at 0.70 on lap 5.
    // After a 50 s gap the player is in the stall at 0.05 on lap 6. Up to a
    // full lap is still to run, so finished stays false and lapsLeft is 1.
    const frames = [
      flagged(0, 0.68, { Lap: 5 }),
      flagged(0.5, 0.7, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 5,
      }),
      flagged(50.5, 0.05, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 6,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(lapsLeft(state, last)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a P1 stall reconnect after an earlier crossing does not finish", () => {
    // Player is P1, crosses once, drives to 0.70, is towed, and reconnects
    // in the stall at 0.05 with the flag showing for the first time.
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.96, p1),
      flagged(0.5, 0.99, p1),
      flagged(1, 0.02, { ...p1, Lap: 10 }),
      flagged(1.5, 0.2, { ...p1, Lap: 10 }),
      flagged(20, 0.7, { ...p1, Lap: 10 }),
      flagged(70, 0.05, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        PlayerCarTowTime: 20,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(lapsLeft(state, last)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a tow that advances Lap and reconnects on pit road does not finish", () => {
    // The older tow test keeps Lap the same. A tow can bump Lap, and a
    // reconnect in the stall with onPit must still not credit the crossing.
    const frames = [
      flagged(0, 0.8),
      flagged(0.5, 0.82, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(30, 0.05, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 10,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        PlayerCarTowTime: 20,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(
      lapsLeft(state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a CarIdxOnPitRoad reconnect after a gap does not finish when Lap advanced", () => {
    const onPitSlot = (
      timeS: number,
      dist: number,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => {
      const { OnPitRoad: _onPit, ...rest } = flagged(timeS, dist, extra);
      return {
        ...rest,
        CarIdxOnPitRoad: [extra.OnPitRoad === true, false],
      };
    };
    const frames = [
      onPitSlot(0, 0.8),
      onPitSlot(0.5, 0.82, { ...checkered, SessionLapsRemainEx: 0 }),
      onPitSlot(30, 0.05, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 10,
        OnPitRoad: true,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(
      lapsLeft(state, frames[frames.length - 1] as TrackerFrame),
    ).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("pit exit then the next line crossing finishes after a stall reconnect", () => {
    const frames = [
      flagged(0, 0.68, { Lap: 5 }),
      flagged(0.5, 0.7, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 5,
      }),
      flagged(50.5, 0.05, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 6,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
      }),
      flagged(51, 0.08, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 6,
        OnPitRoad: true,
      }),
      flagged(51.5, 0.12, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 6,
      }),
    ];
    let dist = 0.12;
    let timeS = 52;
    while (dist < 0.96) {
      dist = Math.min(0.96, dist + 0.04);
      frames.push(
        flagged(timeS, dist, {
          ...checkered,
          SessionLapsRemainEx: 0,
          Lap: 6,
        }),
      );
      timeS += 0.5;
    }
    frames.push(
      flagged(timeS, 0.99, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 6,
      }),
      flagged(timeS + 0.5, 0.02, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 7,
      }),
    );
    const afterReconnect = trackLaps(frames.slice(0, 3), {
      playerCarIdx: PLAYER,
    });
    expect(afterReconnect.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(lapsLeft(state, last)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 0,
      finished: true,
    });
  });

  it("a P1 stall reconnect with no crossing seen still plans one more lap", () => {
    // Player is P1 and has never crossed since tracking began. Distances
    // are in the frame, so the missing-distance shortcut cannot take the
    // flag. After a stall reconnect under the flag, SessionLapsRemainEx is
    // 0; passing that through would under-fuel. Plan one more lap.
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.68, {
        ...p1,
        Lap: 5,
        CarIdxLapDistPct: [0.68, 0.4],
      }),
      flagged(0.5, 0.7, {
        ...p1,
        Lap: 5,
        CarIdxLapDistPct: [0.7, 0.42],
      }),
      flagged(50.5, 0.05, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 6,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        CarIdxLapDistPct: [0.05, 0.1],
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered?.finished).toBe(false);
    expect(lapsLeft(state, last)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a P1 stall reconnect with no crossing since the last gap still plans one more lap", () => {
    // An earlier crossing is wiped by a later on-track gap. The next stall
    // reconnect under the flag is the same no-crossing case as a first join.
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.96, { ...p1, CarIdxLapDistPct: [0.96, 0.4] }),
      flagged(0.5, 0.99, { ...p1, CarIdxLapDistPct: [0.99, 0.42] }),
      flagged(1, 0.02, { ...p1, Lap: 10, CarIdxLapDistPct: [0.02, 0.44] }),
      flagged(1.5, 0.2, { ...p1, Lap: 10, CarIdxLapDistPct: [0.2, 0.46] }),
      flagged(40, 0.5, { ...p1, Lap: 10, CarIdxLapDistPct: [0.5, 0.5] }),
      flagged(40.5, 0.52, { ...p1, Lap: 10, CarIdxLapDistPct: [0.52, 0.52] }),
      flagged(90.5, 0.05, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        CarIdxLapDistPct: [0.05, 0.1],
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered?.finished).toBe(false);
    expect(lapsLeft(state, last)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a P1 car at 0.9 under the flag with RemainEx 0 still plans one more lap", () => {
    // The RemainEx 0 clamp is wider than the stall reconnect. P1 has been
    // seen, has not crossed, and is at 0.9 with the flag showing and
    // RemainEx 0. Passing 0 through would drop the lap still to run.
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.86, { ...p1, CarIdxLapDistPct: [0.86, 0.4] }),
      flagged(0.5, 0.9, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        CarIdxLapDistPct: [0.9, 0.42],
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: false, leaderTaken: false });
    expect(lapsLeft(state, last)).toEqual({
      status: "ok",
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
      distance: { kind: "laps", lapsRemaining: 1 },
    });
  });

  it("an early flag with RemainEx 0 while the leader is short of the line still plans one more lap", () => {
    // Leader is car 1 at 0.95, still short of the line. RemainEx 0 with
    // the flag showing is the same clamp: plan the lap in progress.
    const frames = [
      flagged(0, 0.86, { CarIdxLapDistPct: [0.86, 0.9] }),
      flagged(0.5, 0.9, {
        ...checkered,
        SessionLapsRemainEx: 0,
        CarIdxLapDistPct: [0.9, 0.95],
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: false, leaderTaken: false });
    expect(lapsLeft(state, last)).toEqual({
      status: "ok",
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
      distance: { kind: "laps", lapsRemaining: 1 },
    });
  });

  it("a timed P1 stall reconnect with no lap-time samples stays unknown", () => {
    // RemainEx 32767 is a timed session. The RemainEx 0 clamp does not
    // apply, and with no measured lap and no SDK last lap the result
    // stays unknown until a real capture (EVA-63). The planner then
    // reports insufficient data rather than a guessed lap count.
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.68, {
        ...p1,
        Lap: 5,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 120,
        CarIdxLapDistPct: [0.68, 0.4],
      }),
      flagged(0.5, 0.7, {
        ...p1,
        Lap: 5,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 119.5,
        CarIdxLapDistPct: [0.7, 0.42],
      }),
      flagged(50.5, 0.05, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 32767,
        SessionTimeRemain: 0,
        Lap: 6,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        CarIdxLapDistPct: [0.05, 0.1],
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: false, leaderTaken: false });
    expect(lapsLeft(state, last)).toEqual({
      status: "unknown",
      reasons: ["unknown_leader_lap_time", "unknown_player_lap_time"],
    });
  });

  it("a P1 stall reconnect with missing SessionLapsRemainEx stays unknown", () => {
    // No RemainEx to lean on. Keep no_session_laps until a real capture
    // (EVA-63) rather than inventing a lap count from the flag.
    const p1 = { CarIdxPosition: [1, 2] };
    const withoutRemain = (
      timeS: number,
      dist: number,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => {
      const { SessionLapsRemainEx: _remain, ...rest } = flagged(
        timeS,
        dist,
        extra,
      );
      return rest;
    };
    const frames = [
      withoutRemain(0, 0.68, {
        ...p1,
        Lap: 5,
        CarIdxLapDistPct: [0.68, 0.4],
      }),
      withoutRemain(0.5, 0.7, {
        ...p1,
        Lap: 5,
        CarIdxLapDistPct: [0.7, 0.42],
      }),
      withoutRemain(50.5, 0.05, {
        ...p1,
        ...checkered,
        Lap: 6,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        CarIdxLapDistPct: [0.05, 0.1],
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: false, leaderTaken: false });
    expect(lapsLeft(state, last)).toEqual({
      status: "unknown",
      reasons: ["no_session_laps"],
    });
  });

  it("a tow that advances Lap with unknown pit status does not finish", () => {
    // Pit status unknown is not proof of a line crossing. Crediting the
    // Lap advance would finish a car that may still have the lap to run.
    // Err toward one extra lap; a real capture can settle the tow later
    // (EVA-63).
    const withoutPit = (
      timeS: number,
      dist: number,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => {
      const { OnPitRoad: _onPit, ...rest } = flagged(timeS, dist, extra);
      return rest;
    };
    const frames = [
      withoutPit(0, 0.8),
      withoutPit(0.5, 0.82, { ...checkered, SessionLapsRemainEx: 0 }),
      withoutPit(30, 0.05, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 10,
        PlayerCarTowTime: 20,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.onPitRoad).toBeNull();
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
    expect(lapsLeft(state, last)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a P1 tow with unknown pit status after an earlier crossing does not finish", () => {
    // Samples stay continuous after the crossing so lastCrossS is still
    // set on the reconnect frame. Unknown pit status must skip the P1
    // late-flag finish, the same way a known stall reconnect does.
    const p1 = { CarIdxPosition: [1, 2] };
    const withoutPit = (
      timeS: number,
      dist: number,
      extra: Partial<TrackerFrame> = {},
    ): TrackerFrame => {
      const { OnPitRoad: _onPit, ...rest } = flagged(timeS, dist, extra);
      return rest;
    };
    const frames = [
      withoutPit(0, 0.96, { ...p1, CarIdxLapDistPct: [0.96, 0.4] }),
      withoutPit(0.5, 0.99, { ...p1, CarIdxLapDistPct: [0.99, 0.42] }),
      withoutPit(1, 0.02, {
        ...p1,
        Lap: 10,
        CarIdxLapDistPct: [0.02, 0.44],
      }),
    ];
    let dist = 0.02;
    let timeS = 1.5;
    while (dist < 0.7) {
      dist = Math.min(0.7, dist + 0.04);
      frames.push(
        withoutPit(timeS, dist, {
          ...p1,
          Lap: 10,
          CarIdxLapDistPct: [dist, 0.5],
        }),
      );
      timeS += 0.5;
    }
    frames.push(
      withoutPit(timeS + 50, 0.05, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
        PlayerCarTowTime: 20,
        CarIdxLapDistPct: [0.05, 0.1],
      }),
    );
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered?.finished).toBe(false);
    expect(lapsLeft(state, last)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("P1 pit exit then the next line crossing finishes after a stall reconnect", () => {
    // Same path as the non-leader pit-exit test, with the player in P1 and
    // an earlier crossing, matching the existing P1 stall-reconnect probe.
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.96, p1),
      flagged(0.5, 0.99, p1),
      flagged(1, 0.02, { ...p1, Lap: 10 }),
      flagged(1.5, 0.2, { ...p1, Lap: 10 }),
      flagged(20, 0.7, { ...p1, Lap: 10 }),
      flagged(70, 0.05, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
        OnPitRoad: true,
        PlayerCarInPitStall: true,
        PlayerCarTowTime: 20,
      }),
      flagged(70.5, 0.08, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
        OnPitRoad: true,
      }),
      flagged(71, 0.12, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
      }),
    ];
    let dist = 0.12;
    let timeS = 71.5;
    while (dist < 0.96) {
      dist = Math.min(0.96, dist + 0.04);
      frames.push(
        flagged(timeS, dist, {
          ...p1,
          ...checkered,
          SessionLapsRemainEx: 0,
          Lap: 11,
        }),
      );
      timeS += 0.5;
    }
    frames.push(
      flagged(timeS, 0.99, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
      }),
      flagged(timeS + 0.5, 0.02, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 12,
      }),
    );
    const afterReconnect = trackLaps(frames.slice(0, 6), {
      playerCarIdx: PLAYER,
    });
    expect(afterReconnect.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    expect(
      lapsLeft(afterReconnect.state, frames[5] as TrackerFrame),
    ).toMatchObject({
      kind: "checkered",
      lapsRemaining: 1,
      finished: false,
    });
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
    expect(lapsLeft(state, last)).toMatchObject({
      kind: "checkered",
      lapsRemaining: 0,
      finished: true,
    });
  });

  it("a backwards clock across the line does not finish the player", () => {
    const frames = [
      flagged(10, 0.8),
      flagged(10.5, 0.82, { ...checkered, SessionLapsRemainEx: 0 }),
      flagged(9, 0.1, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 10,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: false, leaderTaken: true });
  });

  it("a session change on a frame with no pit status clears the last known status", () => {
    const tracked = trackLaps([
      {
        SessionTime: 0,
        Lap: 3,
        LapDistPct: 0.9,
        FuelLevel: 30,
        SessionNum: 1,
        OnPitRoad: true,
      },
      {
        SessionTime: 0.5,
        Lap: 3,
        LapDistPct: 0.92,
        FuelLevel: 30,
        SessionNum: 2,
      },
    ]);
    expect(tracked.state.onPitRoad).toBeNull();
    expect(tracked.state.lap.reasons).toContain("session_change");
    expect(tracked.state.lap.reasons).toContain("pit_unknown");
  });

  it("noteDriverChange starts a new stint and clears the median", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = trackLaps(drive.frames).state;
    expect(stintFuelPerLap(before)?.liters).toBeCloseTo(2.4, 9);
    const after = noteDriverChange(before);
    expect(after.state.stint).toBe(2);
    expect(stintFuelPerLap(after.state)).toBeNull();
    expect(after.events.map((event) => event.type)).toEqual([
      "stint_ended",
      "stint_started",
    ]);
    expect(noteDriverChange(initialTrackerState()).state).toEqual(
      initialTrackerState(),
    );
  });

  it("noteDriverChange keeps the old driver's partial lap out of the new median", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const mid = trackLaps(drive.frames);
    expect(mid.state.lap.startFuel).not.toBeNull();
    const swapped = noteDriverChange(mid.state);
    expect(swapped.state.lap.startTimeS).toBeNull();
    expect(swapped.state.lap.startFuel).toBeNull();
    expect(swapped.state.lap.reasons).toContain("driver_change");
    const last = drive.frames[drive.frames.length - 1] as TrackerFrame;
    let state = swapped.state;
    const events: TrackerEvent[] = [];
    // Finish the lap in progress, then one more green lap at 2.4 L.
    const rest = new Drive({
      lap: last.Lap,
      dist: last.LapDistPct,
      fuel: last.FuelLevel,
    });
    rest.drive(1, 90, 2.4).lap_(90, 2.4).drive(0.1, 90, 2.4);
    for (const frame of rest.frames.slice(1)) {
      const step = stepTracker(state, {
        ...frame,
        SessionTime: last.SessionTime + frame.SessionTime,
      });
      state = step.state;
      events.push(...step.events);
    }
    const completed = laps(events);
    expect(completed[0]?.reasons).toContain("driver_change");
    expect(completed[0]?.classification).toBe("excluded");
    expect(stintFuelPerLap(state)?.laps).toBe(1);
  });

  it("a driver swap then a wear change on the next gap starts only one new stint", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, newSet);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const swapped = noteDriverChange(tracked.state);
    expect(swapped.state.stint).toBe(2);
    const last = before[before.length - 1] as TrackerFrame;
    const after = stepTracker(swapped.state, {
      ...last,
      SessionTime: last.SessionTime + 30,
      LapDistPct: last.LapDistPct + 0.01,
      FuelLevel: last.FuelLevel - 0.05,
      ...worn,
    });
    expect(after.state.stint).toBe(2);
    expect(ofType(after.events, "stint_started")).toEqual([]);
  });

  it("a driver swap plus a fuel jump in the same gap starts only one new stint", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, newSet);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const swapped = noteDriverChange(tracked.state);
    expect(swapped.state.stint).toBe(2);
    const last = before[before.length - 1] as TrackerFrame;
    const after = stepTracker(swapped.state, {
      ...last,
      SessionTime: last.SessionTime + 30,
      LapDistPct: last.LapDistPct + 0.01,
      FuelLevel: last.FuelLevel + 20,
      ...worn,
    });
    expect(after.state.stint).toBe(2);
    expect(ofType(after.events, "stint_started")).toEqual([]);
  });

  it("an on-track tow that advances Lap during a gap does not finish the player", () => {
    // Lap unchanged would stay unfinished even without the tow-time guard.
    // This fixture advances Lap, reconnects on track, and keeps tow time
    // positive, so removing that guard would credit a finish.
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.96, p1),
      flagged(0.5, 0.99, p1),
      flagged(1, 0.02, { ...p1, Lap: 10 }),
      flagged(1.5, 0.9, { ...p1, Lap: 10 }),
      flagged(40, 0.02, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
        OnPitRoad: false,
        PlayerCarTowTime: 20,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered?.finished).toBe(false);
    expect(lapsLeft(state, last)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a P1 on-track reconnect under halfway after a gap does not finish, even after a tow", () => {
    // Earlier crossing, then a gap. The flag is first seen on reconnect at
    // 0.25 with Lap unchanged. The late-flag path must not use the clock
    // from before the gap: a tow can put the car back on track under
    // halfway with the lap still to run.
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.96, p1),
      flagged(0.5, 0.99, p1),
      flagged(1, 0.02, { ...p1, Lap: 10 }),
      flagged(1.5, 0.2, { ...p1, Lap: 10 }),
      flagged(20, 0.7, { ...p1, Lap: 10 }),
      flagged(70, 0.25, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 10,
        OnPitRoad: false,
        PlayerCarTowTime: 20,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    const last = frames[frames.length - 1] as TrackerFrame;
    expect(state.checkered?.finished).toBe(false);
    expect(lapsLeft(state, last)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
  });

  it("a P1 gap finish is credited when Lap advanced and the reconnect is on track", () => {
    const p1 = { CarIdxPosition: [1, 2] };
    const frames = [
      flagged(0, 0.96, p1),
      flagged(0.5, 0.99, p1),
      flagged(1, 0.02, { ...p1, Lap: 10 }),
      flagged(1.5, 0.9, { ...p1, Lap: 10 }),
      flagged(40, 0.02, {
        ...p1,
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
        OnPitRoad: false,
      }),
    ];
    const { state } = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(state.checkered).toEqual({ finished: true, leaderTaken: true });
  });

  it("a non-leader finish first seen after a gap stays unfinished until the next crossing", () => {
    // Crossing order during the gap is unknown, so the gap reconnect plans
    // one more lap. The next real crossing finishes the player.
    const frames: TrackerFrame[] = [
      flagged(0, 0.9),
      flagged(0.5, 0.92),
      flagged(30, 0.02, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 10,
        CarIdxLapDistPct: [0.02, 0.1],
      }),
    ];
    const afterGap = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(afterGap.state.checkered).toEqual({
      finished: false,
      leaderTaken: true,
    });
    expect(lapsLeft(afterGap.state, frames[2] as TrackerFrame)).toMatchObject({
      lapsRemaining: 1,
      finished: false,
    });
    let dist = 0.02;
    let timeS = 30.5;
    while (dist < 0.96) {
      dist = Math.min(0.96, dist + 0.04);
      frames.push(
        flagged(timeS, dist, {
          ...checkered,
          SessionLapsRemainEx: 0,
          Lap: 10,
          CarIdxLapDistPct: [dist, Math.min(0.9, dist + 0.05)],
        }),
      );
      timeS += 0.5;
    }
    frames.push(
      flagged(timeS, 0.99, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 10,
        CarIdxLapDistPct: [0.99, 0.2],
      }),
      flagged(timeS + 0.5, 0.02, {
        ...checkered,
        SessionLapsRemainEx: 0,
        Lap: 11,
        CarIdxLapDistPct: [0.02, 0.22],
      }),
    );
    const afterNext = trackLaps(frames, { playerCarIdx: PLAYER });
    expect(afterNext.state.checkered).toEqual({
      finished: true,
      leaderTaken: true,
    });
  });

  it("a wear change of 0.02 or less after a gap is not a tyre stop", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, newSet);
    const last = before[before.length - 1] as TrackerFrame;
    const barely = Object.fromEntries(
      Object.entries(newSet).map(([key, value]) => [key, value - 0.02]),
    ) as typeof newSet;
    const tracked = trackLaps(
      [
        ...before,
        {
          ...last,
          SessionTime: last.SessionTime + 30,
          LapDistPct: last.LapDistPct + 0.01,
          FuelLevel: last.FuelLevel - 0.05,
          ...barely,
        },
      ],
      { playerCarIdx: PLAYER },
    );
    expect(tracked.state.stint).toBe(1);
    expect(stintFuelPerLap(tracked.state)?.liters).toBeCloseTo(2.4, 9);
  });

  it("live on-track wear plus a gap longer than a lap is not a missed stop", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const liveStart = {
      LFwearL: 0.99,
      LFwearM: 0.99,
      LFwearR: 0.99,
      RFwearL: 0.99,
      RFwearM: 0.99,
      RFwearR: 0.99,
      LRwearL: 0.99,
      LRwearM: 0.99,
      LRwearR: 0.99,
      RRwearL: 0.99,
      RRwearM: 0.99,
      RRwearR: 0.99,
    };
    const liveLater = {
      LFwearL: 0.96,
      LFwearM: 0.96,
      LFwearR: 0.96,
      RFwearL: 0.96,
      RFwearM: 0.96,
      RFwearR: 0.96,
      LRwearL: 0.96,
      LRwearM: 0.96,
      LRwearR: 0.96,
      RRwearL: 0.96,
      RRwearM: 0.96,
      RRwearR: 0.96,
    };
    const liveAfterGap = {
      LFwearL: 0.93,
      LFwearM: 0.93,
      LFwearR: 0.93,
      RFwearL: 0.93,
      RFwearM: 0.93,
      RFwearR: 0.93,
      LRwearL: 0.93,
      LRwearM: 0.93,
      LRwearR: 0.93,
      RRwearL: 0.93,
      RRwearM: 0.93,
      RRwearR: 0.93,
    };
    const half = Math.floor(drive.frames.length / 2);
    const before = drive.frames.map((sample, index) => ({
      ...sample,
      ...(index < half ? liveStart : liveLater),
    }));
    const last = before[before.length - 1] as TrackerFrame;
    const tracked = trackLaps(
      [
        ...before,
        {
          ...last,
          SessionTime: last.SessionTime + 130,
          Lap: last.Lap + 2,
          LapDistPct: 0.2,
          FuelLevel: last.FuelLevel - 4,
          OnPitRoad: false,
          ...liveAfterGap,
        },
      ],
      { playerCarIdx: PLAYER },
    );
    expect(ofType(tracked.events, "stint_started").map((e) => e.cause)).toEqual(
      ["session_start"],
    );
    expect(tracked.state.stint).toBe(1);
    expect(stintFuelPerLap(tracked.state)?.liters).toBeCloseTo(2.4, 9);
  });

  it("a refuel hidden in a gap rebaselines frozen wear so a later tyre stop still counts", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const last = before[before.length - 1] as TrackerFrame;
    const afterRefuel = stepTracker(tracked.state, {
      ...last,
      SessionTime: last.SessionTime + 30,
      LapDistPct: last.LapDistPct + 0.01,
      FuelLevel: last.FuelLevel + 20,
      ...fresh,
    });
    expect(afterRefuel.state.stint).toBe(2);
    const next = stepTracker(afterRefuel.state, {
      ...last,
      SessionTime: last.SessionTime + 30.5,
      LapDistPct: last.LapDistPct + 0.02,
      FuelLevel: last.FuelLevel + 19.95,
      ...fresh,
    });
    expect(next.state.wearLiveOnTrack).toBe(false);
    const laterStop = stepTracker(next.state, {
      ...last,
      SessionTime: last.SessionTime + 60.5,
      LapDistPct: last.LapDistPct + 0.03,
      FuelLevel: last.FuelLevel + 19.9,
      ...worn,
    });
    expect(laterStop.state.stint).toBe(3);
    expect(ofType(laterStop.events, "stint_started").at(-1)).toMatchObject({
      cause: "missed_stop",
    });
  });

  it("a driver swap rebaselines frozen wear so a later tyre stop still counts", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, newSet);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const swapped = noteDriverChange(tracked.state);
    const last = before[before.length - 1] as TrackerFrame;
    const afterSwap = stepTracker(swapped.state, {
      ...last,
      SessionTime: last.SessionTime + 30,
      LapDistPct: last.LapDistPct + 0.01,
      FuelLevel: last.FuelLevel - 0.05,
      ...worn,
    });
    expect(afterSwap.state.stint).toBe(2);
    const next = stepTracker(afterSwap.state, {
      ...last,
      SessionTime: last.SessionTime + 30.5,
      LapDistPct: last.LapDistPct + 0.02,
      FuelLevel: last.FuelLevel - 0.1,
      ...worn,
    });
    expect(next.state.wearLiveOnTrack).toBe(false);
    const laterStop = stepTracker(next.state, {
      ...last,
      SessionTime: last.SessionTime + 60.5,
      LapDistPct: last.LapDistPct + 0.03,
      FuelLevel: last.FuelLevel - 0.15,
      ...fresh,
    });
    expect(laterStop.state.stint).toBe(3);
    expect(ofType(laterStop.events, "stint_started").at(-1)).toMatchObject({
      cause: "missed_stop",
    });
  });

  const wearAt = (value: number) => ({
    LFwearL: value,
    LFwearM: value,
    LFwearR: value,
    RFwearL: value,
    RFwearM: value,
    RFwearR: value,
    LRwearL: value,
    LRwearM: value,
    LRwearR: value,
    RRwearL: value,
    RRwearM: value,
    RRwearR: value,
  });

  const withoutWear = (frame: TrackerFrame): TrackerFrame => {
    const stripped = { ...frame };
    delete stripped.LFwearL;
    delete stripped.LFwearM;
    delete stripped.LFwearR;
    delete stripped.RFwearL;
    delete stripped.RFwearM;
    delete stripped.RFwearR;
    delete stripped.LRwearL;
    delete stripped.LRwearM;
    delete stripped.LRwearR;
    delete stripped.RRwearL;
    delete stripped.RRwearM;
    delete stripped.RRwearR;
    return stripped;
  };

  it("a transient on-track wear blip does not hide a later tyre-only gap stop (EVA-93)", () => {
    // One bad on-track reading 0.80 → 0.85 that later returns to 0.80 must
    // not keep wearLiveOnTrack set. A later gap stop 0.80 → 1.00 still
    // starts missed_stop. A refuel is already caught through the fuel jump.
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = drive.frames.map((sample) => ({
      ...sample,
      ...wearAt(0.8),
    }));
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const last = before[before.length - 1] as TrackerFrame;
    const blip = stepTracker(tracked.state, {
      ...last,
      SessionTime: last.SessionTime + 0.5,
      LapDistPct: last.LapDistPct + 0.01,
      FuelLevel: last.FuelLevel - 0.05,
      ...wearAt(0.85),
    });
    expect(blip.state.wearLiveOnTrack).toBe(true);
    const returned = stepTracker(blip.state, {
      ...last,
      SessionTime: last.SessionTime + 1,
      LapDistPct: last.LapDistPct + 0.02,
      FuelLevel: last.FuelLevel - 0.1,
      ...wearAt(0.8),
    });
    expect(returned.state.wearLiveOnTrack).toBe(false);
    const laterStop = stepTracker(returned.state, {
      ...last,
      SessionTime: last.SessionTime + 31,
      LapDistPct: last.LapDistPct + 0.03,
      FuelLevel: last.FuelLevel - 0.15,
      ...wearAt(1),
    });
    expect(laterStop.state.stint).toBe(2);
    expect(ofType(laterStop.events, "stint_started").at(-1)).toMatchObject({
      cause: "missed_stop",
    });
  });

  it("a tyre change hidden behind a no-wear reconnect still starts a missed stop (EVA-93)", () => {
    // The gap reconnect has no wear channels. Fresh wear on the next
    // continuous frame is the hidden tyre change, not live on-track wear.
    // Later tyre-only gap stops must still count.
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const last = before[before.length - 1] as TrackerFrame;
    const reconnect = withoutWear({
      ...last,
      SessionTime: last.SessionTime + 30,
      LapDistPct: last.LapDistPct + 0.01,
      FuelLevel: last.FuelLevel - 0.05,
    });
    expect(reconnect.LFwearL).toBeUndefined();
    const afterGap = stepTracker(tracked.state, reconnect);
    expect(afterGap.state.stint).toBe(1);
    const wearReturns = stepTracker(afterGap.state, {
      ...last,
      SessionTime: last.SessionTime + 30.5,
      LapDistPct: last.LapDistPct + 0.02,
      FuelLevel: last.FuelLevel - 0.1,
      ...fresh,
    });
    expect(wearReturns.state.stint).toBe(2);
    expect(ofType(wearReturns.events, "stint_started").at(-1)).toMatchObject({
      cause: "missed_stop",
    });
    expect(wearReturns.state.wearLiveOnTrack).toBe(false);
    const laterStop = stepTracker(wearReturns.state, {
      ...last,
      SessionTime: last.SessionTime + 60.5,
      LapDistPct: last.LapDistPct + 0.03,
      FuelLevel: last.FuelLevel - 0.15,
      ...worn,
    });
    expect(laterStop.state.stint).toBe(3);
    expect(ofType(laterStop.events, "stint_started").at(-1)).toMatchObject({
      cause: "missed_stop",
    });
  });

  it("a refuel and tyre change behind a no-wear reconnect start only one new stint (EVA-93)", () => {
    // The reconnect shows the fuel jump and no wear. Fresh wear on the next
    // frame is the same stop, not a second missed_stop. A later tyre-only
    // gap stop must still count.
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const last = before[before.length - 1] as TrackerFrame;
    const reconnect = withoutWear({
      ...last,
      SessionTime: last.SessionTime + 30,
      LapDistPct: last.LapDistPct + 0.01,
      FuelLevel: last.FuelLevel + 20,
    });
    const afterGap = stepTracker(tracked.state, reconnect);
    expect(afterGap.state.stint).toBe(2);
    expect(ofType(afterGap.events, "stint_started").at(-1)).toMatchObject({
      cause: "refuel",
    });
    const wearReturns = stepTracker(afterGap.state, {
      ...last,
      SessionTime: last.SessionTime + 30.5,
      LapDistPct: last.LapDistPct + 0.02,
      FuelLevel: last.FuelLevel + 19.95,
      ...fresh,
    });
    expect(wearReturns.state.stint).toBe(2);
    expect(ofType(wearReturns.events, "stint_started")).toEqual([]);
    expect(wearReturns.state.wearLiveOnTrack).toBe(false);
    const laterStop = stepTracker(wearReturns.state, {
      ...last,
      SessionTime: last.SessionTime + 60.5,
      LapDistPct: last.LapDistPct + 0.03,
      FuelLevel: last.FuelLevel + 19.9,
      ...worn,
    });
    expect(laterStop.state.stint).toBe(3);
    expect(ofType(laterStop.events, "stint_started").at(-1)).toMatchObject({
      cause: "missed_stop",
    });
  });

  it("a driver swap before a no-wear reconnect does not start a second stint when wear returns (EVA-93)", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const swapped = noteDriverChange(tracked.state);
    const last = before[before.length - 1] as TrackerFrame;
    const afterGap = stepTracker(
      swapped.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 30,
        LapDistPct: last.LapDistPct + 0.01,
        FuelLevel: last.FuelLevel - 0.05,
      }),
    );
    expect(afterGap.state.stint).toBe(2);
    const wearReturns = stepTracker(afterGap.state, {
      ...last,
      SessionTime: last.SessionTime + 30.5,
      LapDistPct: last.LapDistPct + 0.02,
      FuelLevel: last.FuelLevel - 0.1,
      ...fresh,
    });
    expect(wearReturns.state.stint).toBe(2);
    expect(ofType(wearReturns.events, "stint_started")).toEqual([]);
    expect(wearReturns.state.wearLiveOnTrack).toBe(false);
  });

  it("a pit stop before delayed wear returns does not start a second stint (EVA-93)", () => {
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const last = before[before.length - 1] as TrackerFrame;
    const afterGap = stepTracker(
      tracked.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 30,
        LapDistPct: last.LapDistPct + 0.01,
        FuelLevel: last.FuelLevel - 0.05,
      }),
    );
    const pitIn = stepTracker(
      afterGap.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 30.5,
        LapDistPct: last.LapDistPct + 0.02,
        FuelLevel: last.FuelLevel - 0.1,
        OnPitRoad: true,
      }),
    );
    const pitOut = stepTracker(
      pitIn.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 31,
        LapDistPct: last.LapDistPct + 0.03,
        FuelLevel: last.FuelLevel - 0.15,
        OnPitRoad: false,
      }),
    );
    expect(pitOut.state.stint).toBe(2);
    const wearReturns = stepTracker(pitOut.state, {
      ...last,
      SessionTime: last.SessionTime + 31.5,
      LapDistPct: last.LapDistPct + 0.04,
      FuelLevel: last.FuelLevel - 0.2,
      ...fresh,
    });
    expect(wearReturns.state.stint).toBe(2);
    expect(ofType(wearReturns.events, "stint_started")).toEqual([]);
    expect(wearReturns.state.wearLiveOnTrack).toBe(false);
  });

  it("a second no-wear reconnect keeps a refuel-and-tyre stop as one stint (EVA-93)", () => {
    // Stint 1 at wear 0.80. At +30 s the reconnect shows +20 L and no wear,
    // so the refuel starts stint 2. At +60 s another no-wear gap has no new
    // stop. Fresh 1.00 at +60.5 s is still that same stop's delayed wear.
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const last = before[before.length - 1] as TrackerFrame;
    const afterRefuel = stepTracker(
      tracked.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 30,
        LapDistPct: last.LapDistPct + 0.01,
        FuelLevel: last.FuelLevel + 20,
      }),
    );
    expect(afterRefuel.state.stint).toBe(2);
    expect(ofType(afterRefuel.events, "stint_started").at(-1)).toMatchObject({
      cause: "refuel",
    });
    const secondGap = stepTracker(
      afterRefuel.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 60,
        LapDistPct: last.LapDistPct + 0.02,
        FuelLevel: last.FuelLevel + 19.95,
      }),
    );
    expect(secondGap.state.stint).toBe(2);
    expect(ofType(secondGap.events, "stint_started")).toEqual([]);
    const wearReturns = stepTracker(secondGap.state, {
      ...last,
      SessionTime: last.SessionTime + 60.5,
      LapDistPct: last.LapDistPct + 0.03,
      FuelLevel: last.FuelLevel + 19.9,
      ...fresh,
    });
    expect(wearReturns.state.stint).toBe(2);
    expect(ofType(wearReturns.events, "stint_started")).toEqual([]);
    expect(wearReturns.state.wearLiveOnTrack).toBe(false);
  });

  it("a later tyre-only stop still counts after consecutive no-wear gaps (EVA-93)", () => {
    // After the delayed wear from the combined stop has returned, a later
    // tyre-only gap 1.00 → 0.80 is a new stop and must start missed_stop.
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const last = before[before.length - 1] as TrackerFrame;
    const afterRefuel = stepTracker(
      tracked.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 30,
        LapDistPct: last.LapDistPct + 0.01,
        FuelLevel: last.FuelLevel + 20,
      }),
    );
    const secondGap = stepTracker(
      afterRefuel.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 60,
        LapDistPct: last.LapDistPct + 0.02,
        FuelLevel: last.FuelLevel + 19.95,
      }),
    );
    const wearReturns = stepTracker(secondGap.state, {
      ...last,
      SessionTime: last.SessionTime + 60.5,
      LapDistPct: last.LapDistPct + 0.03,
      FuelLevel: last.FuelLevel + 19.9,
      ...fresh,
    });
    expect(wearReturns.state.stint).toBe(2);
    const laterStop = stepTracker(wearReturns.state, {
      ...last,
      SessionTime: last.SessionTime + 90.5,
      LapDistPct: last.LapDistPct + 0.04,
      FuelLevel: last.FuelLevel + 19.85,
      ...worn,
    });
    expect(laterStop.state.stint).toBe(3);
    expect(ofType(laterStop.events, "stint_started").at(-1)).toMatchObject({
      cause: "missed_stop",
    });
  });

  it("wear on a second gap after a no-wear refuel does not start a guessed second stop (EVA-93)", () => {
    // Same frames fit two stories: tyres changed with the first-gap refuel
    // and wear only arrived on the second reconnect, or the first gap was
    // refuel-only and the second gap was a separate tyre stop. v2 starts
    // missed_stop here. This tracker keeps the already counted stint and
    // leaves that attribution for EVA-63. Once wear has returned, a later
    // tyre-only gap stop still counts.
    const drive = new Drive({ lap: 1, dist: 0.5, fuel: 60 });
    drive.lap_(90, 2.4).lap_(90, 2.4).drive(0.5, 90, 2.4);
    const before = withWear(drive.frames, worn);
    const tracked = trackLaps(before, { playerCarIdx: PLAYER });
    const last = before[before.length - 1] as TrackerFrame;
    const afterRefuel = stepTracker(
      tracked.state,
      withoutWear({
        ...last,
        SessionTime: last.SessionTime + 30,
        LapDistPct: last.LapDistPct + 0.01,
        FuelLevel: last.FuelLevel + 20,
      }),
    );
    expect(afterRefuel.state.stint).toBe(2);
    const secondGap = stepTracker(afterRefuel.state, {
      ...last,
      SessionTime: last.SessionTime + 60,
      LapDistPct: last.LapDistPct + 0.02,
      FuelLevel: last.FuelLevel + 19.95,
      ...fresh,
    });
    expect(secondGap.state.stint).toBe(2);
    expect(ofType(secondGap.events, "stint_started")).toEqual([]);
    expect(secondGap.state.wearLiveOnTrack).toBe(false);
    const laterStop = stepTracker(secondGap.state, {
      ...last,
      SessionTime: last.SessionTime + 90,
      LapDistPct: last.LapDistPct + 0.03,
      FuelLevel: last.FuelLevel + 19.9,
      ...worn,
    });
    expect(laterStop.state.stint).toBe(3);
    expect(ofType(laterStop.events, "stint_started").at(-1)).toMatchObject({
      cause: "missed_stop",
    });
  });
});
