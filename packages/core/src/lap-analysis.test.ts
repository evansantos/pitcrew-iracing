import { describe, expect, it } from "vitest";
import {
  analyzeLaps,
  analyzeSectors,
  bestLapIndex,
  compareSectors,
  type DroppedLap,
  distanceGrid,
  type LapSample,
  type LapSplit,
  type LapSplitResult,
  lapDelta,
  lapTrace,
  pointAtDistance,
  type RecordedLap,
  type SectorSplit,
  sectorBoundaries,
  sectorSplits,
  splitLaps,
} from "./lap-analysis.js";

// Every expected number below is worked out by hand in the comment above it,
// not taken from the legacy lap-delta or sector-analyzer services.
//
// Synthetic recordings use "progress": lap distance plus completed laps, so
// progress 2.25 is a quarter of the way round the second lap of the
// recording. A sample carries LapDistPct = progress - floor(progress).

interface ConstantRecording {
  lapTimeS?: number;
  dt?: number;
  startProgress?: number;
  endS: number;
  speed?: number;
}

/**
 * Constant speed. With the defaults, progress = 0.8975 + t / 100, so the car
 * crosses the line at t = 10.25, 110.25, 210.25, ... and every crossing falls
 * halfway between two samples (t = 10.0 is at 0.9975, t = 10.5 at 0.0025).
 */
function constantSamples(recording: ConstantRecording): LapSample[] {
  const lapTimeS = recording.lapTimeS ?? 100;
  const dt = recording.dt ?? 0.5;
  const startProgress = recording.startProgress ?? 0.8975;
  const count = Math.round(recording.endS / dt) + 1;
  return Array.from({ length: count }, (_, i) => {
    const t = i * dt;
    const progress = startProgress + t / lapTimeS;
    const whole = Math.floor(progress);
    return {
      SessionTime: t,
      Lap: whole + 1,
      LapDistPct: progress - whole,
      Speed: recording.speed ?? 50,
      Throttle: 1,
      Brake: 0,
    };
  });
}

interface Leg {
  from: number;
  to: number;
  durationS: number;
}

const TRACK_M = 4500;

/** Constant speed within each leg, sampled every `dt` from t = 0. */
function samplesFromLegs(legs: Leg[], dt: number): LapSample[] {
  const total = legs.reduce((sum, leg) => sum + leg.durationS, 0);
  const samples: LapSample[] = [];
  for (let i = 0; i * dt <= total + 1e-9; i += 1) {
    const t = i * dt;
    let start = 0;
    let leg: Leg | undefined;
    for (const candidate of legs) {
      if (t < start + candidate.durationS) {
        leg = candidate;
        break;
      }
      start += candidate.durationS;
    }
    if (leg === undefined) {
      // The very end of the last leg.
      leg = legs[legs.length - 1];
      if (leg === undefined) {
        throw new Error("no legs");
      }
      start -= leg.durationS;
    }
    const progress =
      leg.from + ((t - start) / leg.durationS) * (leg.to - leg.from);
    const whole = Math.floor(progress);
    samples.push({
      SessionTime: t,
      Lap: whole + 1,
      LapDistPct: progress - whole,
      Speed: (TRACK_M * (leg.to - leg.from)) / leg.durationS,
      Throttle: 1,
      Brake: 0,
    });
  }
  return samples;
}

/** One lap from progress `lap` to `lap + 1`, equal-distance sectors. */
function lapLegs(lap: number, sectorTimes: number[]): Leg[] {
  const count = sectorTimes.length;
  return sectorTimes.map((durationS, i) => ({
    from: lap + i / count,
    to: lap + (i + 1) / count,
    durationS,
  }));
}

/**
 * The three-lap golden. 4500 m, three equal sectors of 1500 m.
 * - Out-lap fragment from 0.9 to the line at the 90 s pace: 9 s.
 * - Lap A: 30 + 30 + 30 = 90 s.
 * - Lap B: 30 + 29.5 + 30 = 89.5 s. Faster than A by 0.5 s, only in sector 2.
 * - Lap C: 29.75 + 30.5 + 30 = 90.25 s.
 * - In-lap fragment from the line to 0.2 at the 90 s pace: 18 s.
 * Every sector time is a multiple of 0.25 s, the sample interval, so a sample
 * sits on every speed change and linear interpolation is exact.
 * Line crossings: 9, 99, 188.5, 278.75.
 */
function threeLapSamples(): LapSample[] {
  return samplesFromLegs(
    [
      { from: 0.9, to: 1, durationS: 9 },
      ...lapLegs(1, [30, 30, 30]),
      ...lapLegs(2, [30, 29.5, 30]),
      ...lapLegs(3, [29.75, 30.5, 30]),
      { from: 4, to: 4.2, durationS: 18 },
    ],
    0.25,
  );
}

function ok(result: LapSplitResult): LapSplit {
  if (result.status !== "ok") {
    throw new Error(`expected laps, got ${result.reasons.join(", ")}`);
  }
  return result;
}

function lapAt(split: LapSplit, index: number): RecordedLap {
  const lap = split.laps[index];
  if (lap === undefined) {
    throw new Error(`no lap ${index}`);
  }
  return lap;
}

function reasons(dropped: DroppedLap[]): string[] {
  return dropped.map((fragment) => fragment.reason);
}

function expectAllClose(actual: number[], expected: number[], digits = 9) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, i) => {
    expect(value).toBeCloseTo(expected[i] ?? Number.NaN, digits);
  });
}

describe("splitLaps, insufficient data", () => {
  it("empty input", () => {
    expect(splitLaps([])).toEqual({
      status: "insufficient_data",
      reasons: ["no_samples"],
      dropped: [],
    });
  });

  it("a single sample", () => {
    const one = constantSamples({ endS: 0 });
    expect(one).toHaveLength(1);
    expect(splitLaps(one)).toEqual({
      status: "insufficient_data",
      reasons: ["single_sample"],
      dropped: [],
    });
    // One sample that is bad is bad input.
    const [only] = one;
    if (only === undefined) {
      throw new Error("no samples");
    }
    expect(splitLaps([{ ...only, LapDistPct: -1 }])).toEqual({
      status: "insufficient_data",
      reasons: ["invalid_input"],
      dropped: [],
    });
  });

  it("invalid options or a sample outside the SDK ranges", () => {
    const samples = constantSamples({ endS: 230 });
    for (const options of [
      { minSamplesPerLap: 1 },
      { minSamplesPerLap: 2.5 },
      { maxSampleGapS: 0 },
      { maxDistanceStep: 0.5 },
      { maxDistanceStep: Number.NaN },
    ]) {
      expect(splitLaps(samples, options).status).toBe("insufficient_data");
    }
  });

  it("every sample outside the SDK ranges", () => {
    const broken = constantSamples({ endS: 230 }).map((sample) => ({
      ...sample,
      LapDistPct: -1,
    }));
    expect(splitLaps(broken)).toEqual({
      status: "insufficient_data",
      reasons: ["invalid_input"],
      dropped: [],
    });
  });

  it("one usable sample among bad ones is bad input, not a single frame", () => {
    // EVA-81: the recording had more than one frame, so single_sample ("it
    // has only one recorded frame") would be wrong. The rest were bad.
    const [first, second, third] = constantSamples({ endS: 1 });
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("no samples");
    }
    for (const samples of [
      [first, { ...second, Speed: Number.NaN }],
      [{ ...first, LapDistPct: -1 }, second, { ...third, LapDistPct: 2 }],
    ]) {
      expect(splitLaps(samples)).toEqual({
        status: "insufficient_data",
        reasons: ["invalid_input"],
        dropped: [],
      });
    }
  });

  it("never crosses the line", () => {
    // Progress 0.1 to 0.9 over 80 s: no crossing at all. 161 samples.
    const result = splitLaps(constantSamples({ startProgress: 0.1, endS: 80 }));
    expect(result.status).toBe("insufficient_data");
    if (result.status === "insufficient_data") {
      expect(result.reasons).toEqual(["no_complete_lap"]);
      expect(result.dropped).toEqual([
        {
          lap: 1,
          reason: "no_start_crossing",
          startSessionTimeS: 0,
          endSessionTimeS: 80,
          sampleCount: 161,
        },
      ]);
    }
  });

  it("crosses the line once, so neither fragment is a lap", () => {
    // Progress 0.5 to 1.5 over 100 s. The line is at t = 50, which is a
    // sample, so the crossing lands on it exactly.
    const result = splitLaps(
      constantSamples({ startProgress: 0.5, endS: 100 }),
    );
    expect(result.status).toBe("insufficient_data");
    if (result.status === "insufficient_data") {
      expect(reasons(result.dropped)).toEqual([
        "no_start_crossing",
        "no_end_crossing",
      ]);
      expect(result.dropped[0]?.endSessionTimeS).toBeCloseTo(50, 9);
      expect(result.dropped[1]?.startSessionTimeS).toBeCloseTo(50, 9);
      expect(result.dropped[1]?.endSessionTimeS).toBe(100);
    }
  });

  it("drops laps with too few samples", () => {
    // 25 s laps sampled once a second: progress = 0.9 + t / 25, steps of
    // 0.04. Crossings at t = 2.5, 27.5, 52.5, 77.5. Each lap holds the 25
    // samples t = 3..27, under the default minimum of 50.
    const samples = constantSamples({
      lapTimeS: 25,
      dt: 1,
      startProgress: 0.9,
      endS: 80,
    });
    const result = splitLaps(samples);
    expect(result.status).toBe("insufficient_data");
    if (result.status === "insufficient_data") {
      expect(result.reasons).toEqual(["no_complete_lap"]);
      expect(reasons(result.dropped)).toEqual([
        "no_start_crossing",
        "too_few_samples",
        "too_few_samples",
        "too_few_samples",
        "no_end_crossing",
      ]);
      expect(result.dropped[1]?.sampleCount).toBe(25);
    }
    // With the minimum lowered to 25 they are laps, 25 s each.
    const lowered = ok(splitLaps(samples, { minSamplesPerLap: 25 }));
    expectAllClose(
      lowered.laps.map((lap) => lap.lapTimeS),
      [25, 25, 25],
    );
  });
});

describe("splitLaps, lap wrap", () => {
  it("finds the line between samples and drops the out-lap and in-lap", () => {
    // Constant speed, 100 s laps, recording t = 0..330 (661 samples).
    // Crossings at 10.25, 110.25, 210.25, 310.25, each halfway between the
    // samples at x.0 (0.9975) and x.5 (0.0025).
    // - t = 0..10.0 (21 samples) began mid-lap: no_start_crossing.
    // - Three laps of exactly 100 s, 200 samples each (t = 10.5..110.0).
    // - t = 310.5..330 (40 samples) never reached the line: no_end_crossing.
    const split = ok(splitLaps(constantSamples({ endS: 330 })));
    expect(split.laps).toHaveLength(3);
    expectAllClose(
      split.laps.map((lap) => lap.startSessionTimeS),
      [10.25, 110.25, 210.25],
    );
    expectAllClose(
      split.laps.map((lap) => lap.lapTimeS),
      [100, 100, 100],
    );
    expect(split.laps.map((lap) => lap.sampleCount)).toEqual([200, 200, 200]);
    expect(split.laps.map((lap) => lap.lap)).toEqual([2, 3, 4]);
    expect(split.laps.map((lap) => lap.backwardSamples)).toEqual([0, 0, 0]);
    expect(split.laps.map((lap) => lap.bridged)).toEqual([false, false, false]);
    expect(split.laps.map((lap) => lap.bridgedSamples)).toEqual([0, 0, 0]);

    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "no_end_crossing",
    ]);
    const [outLap, inLap] = split.dropped;
    expect(outLap?.lap).toBe(1);
    expect(outLap?.startSessionTimeS).toBe(0);
    expect(outLap?.endSessionTimeS).toBeCloseTo(10.25, 9);
    expect(outLap?.sampleCount).toBe(21);
    expect(inLap?.lap).toBe(5);
    expect(inLap?.startSessionTimeS).toBeCloseTo(310.25, 9);
    expect(inLap?.endSessionTimeS).toBe(330);
    expect(inLap?.sampleCount).toBe(40);
  });

  it("each lap runs from distance 0 at time 0 to distance 1 at the lap time", () => {
    const lap = lapAt(ok(splitLaps(constantSamples({ endS: 230 }))), 0);
    expect(lap.points[0]).toMatchObject({ distance: 0, timeS: 0 });
    const last = lap.points[lap.points.length - 1];
    expect(last?.distance).toBe(1);
    expect(last?.timeS).toBe(lap.lapTimeS);
    // 200 samples plus the two crossings.
    expect(lap.points).toHaveLength(202);
  });

  it("uses lap distance, not the SDK Lap counter, to place the line", () => {
    // iRacing can tick Lap a sample after the distance wraps. Give every
    // sample the Lap of the sample before it: the crossings must not move.
    const clean = constantSamples({ endS: 330 });
    const late = clean.map((sample, i) => ({
      ...sample,
      Lap: clean[i - 1]?.Lap ?? sample.Lap,
    }));
    const split = ok(splitLaps(late));
    expectAllClose(
      split.laps.map((lap) => lap.startSessionTimeS),
      [10.25, 110.25, 210.25],
    );
    expect(split.laps.map((lap) => lap.lap)).toEqual([2, 3, 4]);
  });
});

describe("splitLaps, jitter", () => {
  /**
   * The constant 100 s recording, t = 0..230, with two samples stepped back:
   * - t = 50.0 should read 0.3975; it reads 0.3905, behind t = 49.5 (0.3925).
   * - t = 111.0 should read 0.0075; it reads 0.999, back across the line
   *   from t = 110.5 (0.0025).
   * At constant speed, skipping a sample leaves time at distance exact, so
   * the laps match the clean recording.
   * The legacy interpolateToGrid sorted points by distance, which would put
   * t = 50.0 (0.3905) before t = 49.5 (0.3925): a step of -0.5 s in time.
   */
  function jittered(): LapSample[] {
    const samples = constantSamples({ endS: 230 });
    const at50 = samples[100];
    const at111 = samples[222];
    if (at50 === undefined || at111 === undefined) {
      throw new Error("missing sample");
    }
    expect(at50.SessionTime).toBe(50);
    expect(at111.SessionTime).toBe(111);
    at50.LapDistPct = 0.3905;
    at111.LapDistPct = 0.999;
    at111.Lap = 2;
    return samples;
  }

  it("skips backward samples and keeps the same line and lap times", () => {
    // A backward step across the line is not a second crossing: the
    // crossings stay at 10.25 and 110.25, and the 0.999 sample is skipped.
    const split = ok(splitLaps(jittered()));
    expectAllClose(
      split.laps.map((lap) => lap.startSessionTimeS),
      [10.25, 110.25],
    );
    expectAllClose(
      split.laps.map((lap) => lap.lapTimeS),
      [100, 100],
    );
    expect(split.laps.map((lap) => lap.backwardSamples)).toEqual([1, 1]);
    expect(split.laps.map((lap) => lap.sampleCount)).toEqual([200, 200]);
  });

  it("time at distance matches the clean lap and never steps backwards", () => {
    const clean = ok(splitLaps(constantSamples({ endS: 230 })));
    const noisy = ok(splitLaps(jittered()));
    for (const index of [0, 1]) {
      const noisyLap = lapAt(noisy, index);
      // Distance strictly increasing, time never decreasing.
      for (let i = 1; i < noisyLap.points.length; i += 1) {
        const before = noisyLap.points[i - 1];
        const after = noisyLap.points[i];
        expect(after?.distance ?? 0).toBeGreaterThan(before?.distance ?? 1);
        expect(after?.timeS ?? 0).toBeGreaterThanOrEqual(before?.timeS ?? 1);
      }
      const noisyTrace = lapTrace(noisyLap);
      const cleanTrace = lapTrace(lapAt(clean, index));
      expectAllClose(noisyTrace.timeS, cleanTrace.timeS);
      for (let i = 1; i < noisyTrace.timeS.length; i += 1) {
        const step =
          (noisyTrace.timeS[i] ?? 0) - (noisyTrace.timeS[i - 1] ?? 0);
        expect(step).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

describe("splitLaps, breaks in the recording", () => {
  /** The constant 100 s recording to t = 330 with one sample changed. */
  function withBadSample(atS: number, change: Partial<LapSample>): LapSample[] {
    return constantSamples({ endS: 330 }).map((sample) =>
      sample.SessionTime === atS ? { ...sample, ...change } : sample,
    );
  }

  // EVA-81 changed the next two tests. A lone bad sample at 0.5 s leaves a
  // 1 s hole (149.5 to 150.5), which now bridges under the default 1 s
  // limit. A 0.75 s limit keeps the hole too long, so they still test the
  // break with the same hand-worked numbers. EVA-87: LapDistPct -1 is
  // out of the world and never bridges, so the first test keeps -1 and
  // the default limit; the second still uses SHORT_GAP for other bad fields.
  const SHORT_GAP = { maxSampleGapS: 0.75 };

  it("one sample out of range drops only the lap it falls in", () => {
    // Laps start at 10.25, 110.25 and 210.25. The sample at t = 150 reads
    // LapDistPct -1, so the lap 110.25..210.25 breaks there: 110.25..149.5
    // (79 samples, 110.5..149.5) and 150.5..210.25 (120 samples,
    // 150.5..210.0), both invalid_sample. The bad sample counts in neither.
    // Out-of-world readings are not bridged (EVA-87), so the default 1 s
    // limit still breaks.
    const split = ok(splitLaps(withBadSample(150, { LapDistPct: -1 })));
    expectAllClose(
      split.laps.map((lap) => lap.startSessionTimeS),
      [10.25, 210.25],
    );
    expectAllClose(
      split.laps.map((lap) => lap.lapTimeS),
      [100, 100],
    );
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "invalid_sample",
      "invalid_sample",
      "no_end_crossing",
    ]);
    expect(split.dropped[1]).toMatchObject({ lap: 3, sampleCount: 79 });
    expect(split.dropped[1]?.startSessionTimeS).toBeCloseTo(110.25, 9);
    expect(split.dropped[1]?.endSessionTimeS).toBe(149.5);
    expect(split.dropped[2]).toMatchObject({
      lap: 3,
      startSessionTimeS: 150.5,
      sampleCount: 120,
    });
    expect(split.dropped[2]?.endSessionTimeS).toBeCloseTo(210.25, 9);
  });

  it("any field that is not a finite number in range is a bad sample", () => {
    for (const change of [
      { LapDistPct: 1.2 },
      { LapDistPct: Number.NaN },
      { SessionTime: Number.NaN },
      { Lap: Number.POSITIVE_INFINITY },
      { Speed: Number.NaN },
      { Throttle: Number.NaN },
      { Brake: Number.NEGATIVE_INFINITY },
    ]) {
      const split = ok(splitLaps(withBadSample(150, change), SHORT_GAP));
      expect(split.laps).toHaveLength(2);
      expect(reasons(split.dropped)).toContain("invalid_sample");
      // With the default limit the same hole bridges and every lap stays.
      const bridged = ok(splitLaps(withBadSample(150, change)));
      expect(bridged.laps).toHaveLength(3);
      expect(reasons(bridged.dropped)).not.toContain("invalid_sample");
      expect(bridged.laps.map((lap) => lap.bridged)).toEqual([
        false,
        true,
        false,
      ]);
      expect(bridged.laps[1]?.bridgedSamples).toBe(1);
    }
  });

  it("a bad first or last sample only shortens the fragments at the ends", () => {
    // t = 0 and t = 330 are the out-lap's first and in-lap's last samples.
    // Every lap stays, and the fragments keep their usual reasons.
    const samples = constantSamples({ endS: 330 });
    const last = samples.length - 1;
    const split = ok(
      splitLaps(
        samples.map((sample, i) =>
          i === 0 || i === last ? { ...sample, LapDistPct: -1 } : sample,
        ),
      ),
    );
    expect(split.laps).toHaveLength(3);
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "no_end_crossing",
    ]);
    expect(split.dropped[0]).toMatchObject({
      startSessionTimeS: 0.5,
      sampleCount: 20,
    });
    expect(split.dropped[1]).toMatchObject({
      endSessionTimeS: 329.5,
      sampleCount: 39,
    });
  });

  it("a run of bad samples is one break", () => {
    // t = 150..155 all read -1: still one break, the same two fragments.
    const split = ok(
      splitLaps(
        constantSamples({ endS: 330 }).map((sample) =>
          sample.SessionTime >= 150 && sample.SessionTime <= 155
            ? { ...sample, LapDistPct: -1 }
            : sample,
        ),
      ),
    );
    expect(split.laps).toHaveLength(2);
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "invalid_sample",
      "invalid_sample",
      "no_end_crossing",
    ]);
    expect(split.dropped[2]?.startSessionTimeS).toBe(155.5);
  });

  it("a gap in SessionTime drops the lap it falls in", () => {
    // Constant 100 s recording to t = 330 with t = 150.5..159.5 missing: a
    // 10 s step, over the 1 s limit. The lap 110.25..210.25 becomes two
    // fragments, 110.25..150 and 160..210.25, both time_gap.
    const samples = constantSamples({ endS: 330 }).filter(
      (sample) => sample.SessionTime <= 150 || sample.SessionTime >= 160,
    );
    const split = ok(splitLaps(samples));
    expectAllClose(
      split.laps.map((lap) => lap.startSessionTimeS),
      [10.25, 210.25],
    );
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "time_gap",
      "time_gap",
      "no_end_crossing",
    ]);
    expect(split.dropped[1]?.startSessionTimeS).toBeCloseTo(110.25, 9);
    expect(split.dropped[1]?.endSessionTimeS).toBe(150);
    expect(split.dropped[2]?.startSessionTimeS).toBe(160);
    expect(split.dropped[2]?.endSessionTimeS).toBeCloseTo(210.25, 9);
    // 160..210 at 0.5 s.
    expect(split.dropped[2]?.sampleCount).toBe(101);
  });

  it("SessionTime going backwards (a new session) is a break", () => {
    // Two copies of the t = 0..230 recording back to back. Each has two
    // laps; the in-lap of the first and the out-lap of the second are cut by
    // the reset.
    const first = constantSamples({ endS: 230 });
    const split = ok(splitLaps([...first, ...constantSamples({ endS: 230 })]));
    expect(split.laps).toHaveLength(4);
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "time_gap",
      "time_gap",
      "no_end_crossing",
    ]);
  });

  it("a jump in lap distance (tow, reset) is a break", () => {
    // From t = 150 on, progress is 0.2 further: 149.5 reads 0.3925 and 150
    // reads 0.5975, a step of 0.205, over the 0.05 limit. The next line
    // comes 20 s early, at 190.25, and the lap after runs to 290.25.
    const samples = constantSamples({ endS: 300 }).map((sample) => {
      if (sample.SessionTime < 150) {
        return sample;
      }
      const progress = 0.8975 + sample.SessionTime / 100 + 0.2;
      const whole = Math.floor(progress);
      return { ...sample, Lap: whole + 1, LapDistPct: progress - whole };
    });
    const split = ok(splitLaps(samples));
    expectAllClose(
      split.laps.map((lap) => lap.startSessionTimeS),
      [10.25, 190.25],
    );
    expectAllClose(
      split.laps.map((lap) => lap.lapTimeS),
      [100, 100],
    );
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "position_jump",
      "position_jump",
      "no_end_crossing",
    ]);
    expect(split.dropped[1]?.endSessionTimeS).toBe(149.5);
    expect(split.dropped[2]?.startSessionTimeS).toBe(150);
  });

  it("a fragment between two breaks keeps the break as its reason", () => {
    // A lone sample cut off on both sides by time gaps.
    const samples = constantSamples({ endS: 230 });
    const lone = { ...samples[0], SessionTime: 500 } as LapSample;
    const after = constantSamples({ endS: 230 }).map((sample) => ({
      ...sample,
      SessionTime: sample.SessionTime + 1000,
    }));
    const split = ok(splitLaps([...samples, lone, ...after]));
    expect(split.laps).toHaveLength(4);
    expect(split.dropped[2]).toMatchObject({
      reason: "time_gap",
      sampleCount: 1,
      startSessionTimeS: 500,
      endSessionTimeS: 500,
    });
  });
});

describe("splitLaps, a short hole of bad samples (EVA-81)", () => {
  // 20 Hz, 100 s laps, constant speed: progress = 0.89775 + t / 100. Lines
  // at t = 10.225, 110.225, 210.225 and 310.225, each halfway between two
  // samples (110.20 reads 0.99975, 110.25 reads 0.00025). Sample i is at
  // t = i * 0.05, so 110.20 is index 2204 and 110.25 is index 2205.
  // Unbroken, each lap has 2000 samples (10.25..110.20 for the first).
  const DT = 0.05;
  const START = 0.89775;

  function twentyHz(): LapSample[] {
    return constantSamples({ dt: DT, startProgress: START, endS: 330 });
  }

  function withBad(indices: readonly number[]): LapSample[] {
    const bad = new Set(indices);
    return twentyHz().map((sample, i) =>
      bad.has(i) ? { ...sample, LapDistPct: Number.NaN } : sample,
    );
  }

  function range(from: number, to: number): number[] {
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  }

  function expectEveryLap(split: LapSplit) {
    expectAllClose(
      split.laps.map((lap) => lap.startSessionTimeS),
      [10.225, 110.225, 210.225],
    );
    expectAllClose(
      split.laps.map((lap) => lap.lapTimeS),
      [100, 100, 100],
    );
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "no_end_crossing",
    ]);
  }

  it("the clean recording has three laps of 2000 samples", () => {
    const split = ok(splitLaps(twentyHz()));
    expectEveryLap(split);
    expect(split.laps.map((lap) => lap.sampleCount)).toEqual([
      2000, 2000, 2000,
    ]);
  });

  it("a bad sample just before the line keeps both laps", () => {
    // 110.20 is bad. 110.15 (0.99925) and 110.25 (0.00025) are 0.1 s and
    // 0.001 of a lap apart across the line, so the hole bridges and the
    // crossing is interpolated between them: 110.15 + 0.1 * 0.75 = 110.225.
    // The bad sample counts in neither lap.
    const split = ok(splitLaps(withBad([2204])));
    expectEveryLap(split);
    expect(split.laps.map((lap) => lap.sampleCount)).toEqual([
      1999, 2000, 2000,
    ]);
    // The hole sits on the line, so both laps around it are bridged.
    expect(split.laps.map((lap) => lap.bridged)).toEqual([true, true, false]);
    expect(split.laps.map((lap) => lap.bridgedSamples)).toEqual([1, 1, 0]);
  });

  it("a bad sample just after the line keeps both laps", () => {
    // 110.25 is bad; 110.20 (0.99975) and 110.30 (0.00075) bridge it.
    const split = ok(splitLaps(withBad([2205])));
    expectEveryLap(split);
    expect(split.laps.map((lap) => lap.sampleCount)).toEqual([
      2000, 1999, 2000,
    ]);
    expect(split.laps.map((lap) => lap.bridged)).toEqual([true, true, false]);
    expect(split.laps.map((lap) => lap.bridgedSamples)).toEqual([1, 1, 0]);
  });

  it("a few bad samples straddling the line keep both laps", () => {
    // 110.10..110.35 are bad (6 samples). 110.05 (0.99825) and 110.40
    // (0.00175) are 0.35 s and 0.0035 of a lap apart: still within limits.
    const split = ok(splitLaps(withBad(range(2202, 2207))));
    expectEveryLap(split);
    // Three bad samples fall on each side of the line.
    expect(split.laps.map((lap) => lap.sampleCount)).toEqual([
      1997, 1997, 2000,
    ]);
    expect(split.laps.map((lap) => lap.bridged)).toEqual([true, true, false]);
    expect(split.laps.map((lap) => lap.bridgedSamples)).toEqual([6, 6, 0]);
    // The second lap starts on the interpolated crossing and its first real
    // point is 110.40, 0.175 s later.
    const second = lapAt(split, 1);
    expect(second.points[0]).toMatchObject({ distance: 0, timeS: 0 });
    expect(second.points[1]?.timeS).toBeCloseTo(0.175, 9);
    expect(second.points[1]?.distance).toBeCloseTo(0.00175, 9);
  });

  it("a bad sample mid-lap bridges the same way", () => {
    // The same rule applies anywhere in the lap: a bad sample is treated as
    // if it were missing. 150.00 is index 3000.
    const split = ok(splitLaps(withBad([3000])));
    expectEveryLap(split);
    expect(split.laps.map((lap) => lap.sampleCount)).toEqual([
      2000, 1999, 2000,
    ]);
    expect(split.laps.map((lap) => lap.bridged)).toEqual([false, true, false]);
    expect(split.laps[1]?.bridgedSamples).toBe(1);
    // Time along the lap is unchanged: constant speed, so 100 x seconds.
    const trace = lapTrace(lapAt(split, 1), 5);
    expectAllClose(trace.timeS, [0, 25, 50, 75, 100]);
  });

  it("a hole longer than maxSampleGapS still breaks", () => {
    // 110.00..111.00 are bad (21 samples). 109.95 and 111.05 are 1.1 s
    // apart, over the 1 s limit: both laps around that line are dropped.
    const split = ok(splitLaps(withBad(range(2200, 2220))));
    expectAllClose(
      split.laps.map((lap) => lap.startSessionTimeS),
      [210.225],
    );
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "invalid_sample",
      "invalid_sample",
      "no_end_crossing",
    ]);
    expect(split.dropped[1]?.endSessionTimeS).toBeCloseTo(109.95, 9);
    expect(split.dropped[2]?.startSessionTimeS).toBeCloseTo(111.05, 9);
  });

  it("a short hole with a jump across it still breaks", () => {
    // 150.00 is bad and from 150.05 on progress is 0.2 further, so the step
    // from 149.95 to 150.05 is 0.201 of a lap, over the 0.05 limit. That is
    // not a hole to bridge; the reason stays invalid_sample.
    const samples = withBad([3000]).map((sample, i) => {
      if (i <= 3000) {
        return sample;
      }
      const progress = START + sample.SessionTime / 100 + 0.2;
      const whole = Math.floor(progress);
      return { ...sample, Lap: whole + 1, LapDistPct: progress - whole };
    });
    const split = ok(splitLaps(samples));
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "invalid_sample",
      "invalid_sample",
      "no_end_crossing",
    ]);
  });

  it("the limits that bridge a hole are the ones passed in", () => {
    // 110.20 bad leaves a 0.1 s hole; a 0.08 s limit makes it too long.
    const split = ok(splitLaps(withBad([2204]), { maxSampleGapS: 0.08 }));
    expect(reasons(split.dropped)).toContain("invalid_sample");
    expect(split.laps).toHaveLength(1);
  });
});

describe("splitLaps, bridged holes and the gap limit (EVA-87)", () => {
  it("good neighbours exactly 1.0 s apart bridge", () => {
    // dt = 0.5 s, so one bad sample at t = 150 leaves 149.5 and 150.5, a
    // gap of exactly 1.0 s. The default limit is inclusive: dt > 1 breaks.
    const samples = constantSamples({ endS: 330 }).map((sample) =>
      sample.SessionTime === 150
        ? { ...sample, LapDistPct: Number.NaN }
        : sample,
    );
    const split = ok(splitLaps(samples));
    expect(split.laps).toHaveLength(3);
    expect(reasons(split.dropped)).not.toContain("invalid_sample");
    expect(split.laps.map((lap) => lap.bridged)).toEqual([false, true, false]);
    expect(split.laps[1]?.bridgedSamples).toBe(1);
    expect(split.laps[1]?.lapTimeS).toBeCloseTo(100, 9);
  });

  it("good neighbours just over 1.0 s apart still break", () => {
    // Two bad samples at 0.5 s: 149.5 to 151.0 is 1.5 s. Also pin a 1.05 s
    // hole at 20 Hz (20 bad samples: 0.05 * 21 = 1.05).
    const halfSecond = constantSamples({ endS: 330 }).map((sample) =>
      sample.SessionTime === 150 || sample.SessionTime === 150.5
        ? { ...sample, LapDistPct: Number.NaN }
        : sample,
    );
    const splitHalf = ok(splitLaps(halfSecond));
    expect(splitHalf.laps).toHaveLength(2);
    expect(reasons(splitHalf.dropped)).toContain("invalid_sample");

    const dt = 0.05;
    const twentyHz = constantSamples({
      dt,
      startProgress: 0.89775,
      endS: 330,
    });
    const justOver = twentyHz.map((sample, i) =>
      i >= 3000 && i <= 3019 ? { ...sample, LapDistPct: Number.NaN } : sample,
    );
    const splitOver = ok(splitLaps(justOver));
    expect(reasons(splitOver.dropped)).toContain("invalid_sample");
    expect(splitOver.laps.map((lap) => lap.bridged)).not.toContain(true);
  });

  it("good neighbours 1.0 s apart at 20 Hz bridge", () => {
    // 19 bad samples at 20 Hz: last good at 149.95, first good at 150.95,
    // 1.0 s apart. Sample i is at t = i * 0.05, so 150.00 is index 3000.
    const samples = constantSamples({
      dt: 0.05,
      startProgress: 0.89775,
      endS: 330,
    }).map((sample, i) =>
      i >= 3000 && i <= 3018 ? { ...sample, LapDistPct: Number.NaN } : sample,
    );
    const split = ok(splitLaps(samples));
    expect(split.laps).toHaveLength(3);
    expect(reasons(split.dropped)).not.toContain("invalid_sample");
    expect(split.laps[1]?.bridged).toBe(true);
    expect(split.laps[1]?.bridgedSamples).toBe(19);
  });

  it("a sub-second LapDistPct -1 blip is not bridged", () => {
    // iRacing writes -1 when the car is out of the world. A tow or reset
    // can put the car back within 5% of a lap in under a second, so the
    // hole must break rather than invent a driven path. One -1 at 20 Hz
    // leaves good neighbours 0.1 s apart, which would otherwise bridge.
    const samples = constantSamples({
      dt: 0.05,
      startProgress: 0.89775,
      endS: 330,
    }).map((sample, i) =>
      i === 3000 ? { ...sample, LapDistPct: -1 } : sample,
    );
    const split = ok(splitLaps(samples));
    expect(split.laps).toHaveLength(2);
    expect(reasons(split.dropped)).toEqual([
      "no_start_crossing",
      "invalid_sample",
      "invalid_sample",
      "no_end_crossing",
    ]);
    expect(split.laps.every((lap) => !lap.bridged)).toBe(true);
  });

  it("a faster bridged lap is listed but is not the best lap", () => {
    // threeLapSamples: A 90, B 89.5, C 90.25. Punch one NaN into B so B is
    // bridged. B stays in the list; A is the best unbridged lap.
    const samples = threeLapSamples().map((sample) =>
      sample.SessionTime === 120 ? { ...sample, Speed: Number.NaN } : sample,
    );
    const split = ok(splitLaps(samples));
    expect(split.laps).toHaveLength(3);
    expect(split.laps[1]?.bridged).toBe(true);
    expect(split.laps[1]?.lapTimeS).toBeCloseTo(89.5, 9);
    expect(bestLapIndex(split.laps)).toBe(0);

    const sectors = analyzeSectors(split.laps);
    if (sectors.status !== "ok") {
      throw new Error("expected sectors");
    }
    // Sector 2 of B is still 29.5 s, but B is bridged, so A and C's 30 s
    // wins that sector (earliest, A).
    expect(sectors.best.map((best) => best.lapIndex)).toEqual([2, 0, 0]);

    const analysis = analyzeLaps(samples, { gridPoints: 7 });
    if (analysis.status !== "ok") {
      throw new Error("expected analysis");
    }
    expect(analysis.laps).toHaveLength(3);
    expect(analysis.bestLapIndex).toBe(0);
    expect(analysis.deltas[0]?.referenceLap).toBe(analysis.laps[0]?.lap);
  });

  it("when every lap is bridged, the fastest bridged lap is the reference", () => {
    // Same three laps, one NaN in each: A 90, B 89.5, C 90.25. No clean lap
    // remains, so B is the best again.
    const samples = threeLapSamples().map((sample) =>
      sample.SessionTime === 50 ||
      sample.SessionTime === 120 ||
      sample.SessionTime === 220
        ? { ...sample, Speed: Number.NaN }
        : sample,
    );
    const split = ok(splitLaps(samples));
    expect(split.laps).toHaveLength(3);
    expect(split.laps.every((lap) => lap.bridged)).toBe(true);
    expect(bestLapIndex(split.laps)).toBe(1);
    const analysis = analyzeLaps(samples, { gridPoints: 7 });
    if (analysis.status !== "ok") {
      throw new Error("expected analysis");
    }
    expect(analysis.bestLapIndex).toBe(1);
  });

  it("a bridged hole that ends exactly on the line marks only the finishing lap", () => {
    // startProgress 0.9 puts a sample on each line: t = 10, 110, 210.
    // t = 109.5 is bad. The first good sample after the hole is 110.0, on
    // the line. The lap 10..110 interpolates its finish across the hole, so
    // it is bridged. The next lap starts on the good sample at 110.0, so it
    // is not marked.
    const samples = constantSamples({
      startProgress: 0.9,
      endS: 230,
    }).map((sample) =>
      sample.SessionTime === 109.5 ? { ...sample, Speed: Number.NaN } : sample,
    );
    const split = ok(splitLaps(samples));
    expect(split.laps).toHaveLength(2);
    expect(split.laps[0]?.startSessionTimeS).toBeCloseTo(10, 9);
    expect(split.laps[0]?.lapTimeS).toBeCloseTo(100, 9);
    expect(split.laps[0]?.bridged).toBe(true);
    expect(split.laps[0]?.bridgedSamples).toBe(1);
    expect(split.laps[1]?.startSessionTimeS).toBeCloseTo(110, 9);
    expect(split.laps[1]?.bridged).toBe(false);
    expect(split.laps[1]?.bridgedSamples).toBe(0);
  });

  it("a bridged hole that starts exactly on the line marks only the next lap", () => {
    // t = 110.0 sits on the line and is good. t = 110.5 is bad. The lap
    // that finishes at 110 ends on that good sample, so it stays clean.
    // The lap that starts at 110 interpolates across the hole.
    const samples = constantSamples({
      startProgress: 0.9,
      endS: 230,
    }).map((sample) =>
      sample.SessionTime === 110.5 ? { ...sample, Speed: Number.NaN } : sample,
    );
    const split = ok(splitLaps(samples));
    expect(split.laps).toHaveLength(2);
    expect(split.laps[0]?.bridged).toBe(false);
    expect(split.laps[1]?.bridged).toBe(true);
    expect(split.laps[1]?.bridgedSamples).toBe(1);
  });
});

describe("splitLaps, dropped frames (EVA-100)", () => {
  // Every recording here goes 1/100 of a lap a second from 0.89775, so the
  // lines are at t = 10.225, 110.225, 210.225 and 310.225. At 20 Hz sample i
  // is at t = i * 0.05: 150.00 is index 3000.
  const PACE = { startProgress: 0.89775, lapTimeS: 100 };

  function twentyHz(): LapSample[] {
    return constantSamples({ ...PACE, dt: 0.05, endS: 330 });
  }

  /** The recording with samples `from` to `to` never received. */
  function without(
    samples: readonly LapSample[],
    from: number,
    to: number,
  ): LapSample[] {
    return samples.filter((_, i) => i < from || i > to);
  }

  /** The same drive, sampled at times given in 60 Hz ticks. */
  function samplesAtTicks(ticks: readonly number[]): LapSample[] {
    return ticks.map((tick) => {
      const t = tick / 60;
      const progress = PACE.startProgress + t / PACE.lapTimeS;
      const whole = Math.floor(progress);
      return {
        SessionTime: t,
        Lap: whole + 1,
        LapDistPct: progress - whole,
        Speed: 50,
        Throttle: 1,
        Brake: 0,
      };
    });
  }

  function bridged(split: LapSplit): boolean[] {
    return split.laps.map((lap) => lap.bridged);
  }

  function bridgedSamples(split: LapSplit): number[] {
    return split.laps.map((lap) => lap.bridgedSamples);
  }

  it("on a short oval, 0.9 s of lost frames is a gap and a tow is still a jump", () => {
    // 16 s a lap at 20 Hz. The last frame before the hole is at t = 23.95 and
    // the next at 24.85. 0.9 s of driving is 0.9 / 16 = 0.05625 of a lap, over
    // the 0.05 step limit though under the 1 s gap limit.
    const lost = without(
      constantSamples({ lapTimeS: 16, dt: 0.05, endS: 60 }),
      480,
      496,
    );
    const broken = (samples: readonly LapSample[]) =>
      reasons(ok(splitLaps(samples)).dropped).slice(1, 3);
    expect(broken(lost)).toEqual(["time_gap", "time_gap"]);

    // Put down elsewhere after the same hole: 0.05 further than driving at
    // that pace gets (0.10625, 1.9 times as far), or 0.2 behind.
    const movedBy = (offset: number) =>
      lost.map((sample) => {
        if (sample.SessionTime < 24) {
          return sample;
        }
        const progress = 0.8975 + sample.SessionTime / 16 + offset;
        const whole = Math.floor(progress);
        return { ...sample, Lap: whole + 1, LapDistPct: progress - whole };
      });
    expect(broken(movedBy(0.05))).toEqual(["position_jump", "position_jump"]);
    expect(broken(movedBy(-0.2))).toEqual(["position_jump", "position_jump"]);
  });

  it("a lap shortened by dropped frames is marked and is not the best lap", () => {
    // 150.00 to 150.80 are missing (17 samples), so 149.95 is followed by
    // 150.85, 0.9 s later. The car comes back 0.04 of a lap further on, where
    // 0.9 s of driving is 0.009, so from there it is 0.031 of a lap (3.1 s)
    // ahead and the next lines come at 207.125 and 307.125.
    // Laps: 100, 207.125 - 110.225 = 96.9, 100.
    // The gap runs from 0.39725 to 0.43725 of lap 2, inside sector 2, which
    // takes 33.333 - 3.1 = 30.233 s instead of 33.333 s.
    const samples = without(twentyHz(), 3000, 3016).map((sample) => {
      if (sample.SessionTime < 150) {
        return sample;
      }
      const progress = PACE.startProgress + sample.SessionTime / 100 + 0.031;
      const whole = Math.floor(progress);
      return { ...sample, Lap: whole + 1, LapDistPct: progress - whole };
    });
    const analysis = analyzeLaps(samples);
    if (analysis.status !== "ok") {
      throw new Error("expected analysis");
    }
    const { laps, sectors } = analysis;
    expectAllClose(
      laps.map((lap) => lap.lapTimeS),
      [100, 96.9, 100],
    );
    expect(laps.map((lap) => lap.bridged)).toEqual([false, true, false]);
    expect(laps.map((lap) => lap.bridgedSamples)).toEqual([0, 17, 0]);

    // The two clean laps tie but for rounding, so either may be picked.
    expect([0, 2]).toContain(analysis.bestLapIndex);
    expect([0, 2]).toContain(bestLapIndex(laps));

    // The marked lap still has the fastest sector 2; it just isn't picked.
    expect(sectors.laps[1]?.splits[1]?.timeS).toBeCloseTo(100 / 3 - 3.1, 9);
    for (const best of sectors.best) {
      expect([0, 2]).toContain(best.lapIndex);
    }
    expect(sectors.theoreticalBestS).toBeCloseTo(100, 9);
  });

  it("one missing frame is not marked, two are", () => {
    // Without 150.00 the step is 149.95 to 150.05, 0.1 s: two intervals, one
    // frame missing.
    const one = ok(splitLaps(without(twentyHz(), 3000, 3000)));
    expect(bridged(one)).toEqual([false, false, false]);
    expect(bridgedSamples(one)).toEqual([0, 0, 0]);
    // Without 150.05 too it is 0.15 s: three intervals, two frames missing.
    const two = ok(splitLaps(without(twentyHz(), 3000, 3001)));
    expect(bridged(two)).toEqual([false, true, false]);
    expect(bridgedSamples(two)).toEqual([0, 2, 0]);
    expect(two.laps[1]?.lapTimeS).toBeCloseTo(100, 9);
  });

  it("uneven timing is not marked", () => {
    // 20 Hz is every third 60 Hz tick. Here the steps wander from 1 to 7
    // ticks and the median stays 3. The longest is 7 / 3 = 2.33 intervals,
    // which rounds to 2: one frame missing at most. The steps add up to 27
    // ticks (0.45 s), and 240 s / 0.45 s is 533.3 rounds.
    const steps = [3, 2, 4, 3, 5, 1, 3, 3, 3];
    const late = [3, 2, 4, 3, 7, 1, 2, 2, 3];
    const ticks = [0];
    for (let i = 0; i < 534 * steps.length; i += 1) {
      const pattern = Math.floor(i / steps.length) % 2 === 0 ? steps : late;
      ticks.push((ticks[i] ?? 0) + (pattern[i % steps.length] ?? 0));
    }
    const split = ok(splitLaps(samplesAtTicks(ticks)));
    expect(split.laps).toHaveLength(2);
    expect(bridged(split)).toEqual([false, false]);
  });

  it("dropped frames across the finish line mark both laps", () => {
    // 110.10 to 110.35 are missing (6 samples) and the line is at 110.225.
    const split = ok(splitLaps(without(twentyHz(), 2202, 2207)));
    expectAllClose(
      split.laps.map((lap) => lap.lapTimeS),
      [100, 100, 100],
    );
    expect(bridged(split)).toEqual([true, true, false]);
    expect(bridgedSamples(split)).toEqual([6, 6, 0]);
  });

  it("each side of a break is measured against its own frame rate", () => {
    // 60 Hz until t = 120, nothing for 2 s, then 20 Hz until t = 330. One
    // whole lap on each side: 10.225 to 110.225 and 210.225 to 310.225. The
    // 60 Hz side has more samples, so its interval is also the median of the
    // whole recording; against that, every 20 Hz step is two frames short.
    const fast = Array.from({ length: 7201 }, (_, i) => i);
    const slow = Array.from({ length: 4161 }, (_, i) => 7320 + i * 3);
    const clean = ok(splitLaps(samplesAtTicks([...fast, ...slow])));
    expect(reasons(clean.dropped)).toContain("time_gap");
    expect(clean.laps).toHaveLength(2);
    expect(bridged(clean)).toEqual([false, false]);

    // Two frames missing on each side: 50.000 and 50.017 at 60 Hz (a step of
    // 0.05 s, the normal step at 20 Hz), 250.00 and 250.05 at 20 Hz.
    const dropped = new Set([3000, 3001, 15000, 15003]);
    const holes = ok(
      splitLaps(
        samplesAtTicks([...fast, ...slow].filter((tick) => !dropped.has(tick))),
      ),
    );
    expect(bridged(holes)).toEqual([true, true]);
    expect(bridgedSamples(holes)).toEqual([2, 2]);
  });

  it("a frame rate that drops with no break marks no lap", () => {
    // 60 Hz until t = 150, then 20 Hz until t = 330, so lap 3 (210.225 to
    // 310.225) is all at 20 Hz. 9000 of the 12600 steps are 1 tick; against
    // that, every 20 Hz step (3 ticks) is two frames short.
    // The first 3-tick step has 20 steps of 1 tick before it and 20 of 3
    // after it. With itself that is 41, and the middle one is a 3.
    const fast = Array.from({ length: 9001 }, (_, i) => i);
    const slow = Array.from({ length: 3600 }, (_, i) => 9003 + i * 3);
    const split = ok(splitLaps(samplesAtTicks([...fast, ...slow])));
    expect(bridged(split)).toEqual([false, false, false]);
  });

  it("dropped frames after the frame rate rises with no break are marked", () => {
    // 20 Hz until t = 250, then 60 Hz until t = 330: 5000 steps of 3 ticks,
    // then 4800 of 1. Ticks 16201 to 16205 (t = 270, lap 3) are missing, so
    // one step is 6 ticks, 0.1 s: five frames short at 60 Hz, but only one
    // at the 20 Hz most of the recording has.
    const slow = Array.from({ length: 5001 }, (_, i) => i * 3);
    const fast = Array.from({ length: 4800 }, (_, i) => 15001 + i).filter(
      (tick) => tick < 16201 || tick > 16205,
    );
    const split = ok(splitLaps(samplesAtTicks([...slow, ...fast])));
    expect(bridged(split)).toEqual([false, false, true]);
    expect(bridgedSamples(split)).toEqual([0, 0, 5]);
  });

  it("samples with a repeated time do not shrink the interval", () => {
    // Every sample is there three times, so two of every three steps are 0 s.
    // The interval is still 0.05 s. 150.00 and 150.05 are missing in the
    // second recording.
    const repeated = (samples: LapSample[]) =>
      samples.flatMap((sample) => [sample, { ...sample }, { ...sample }]);
    const clean = ok(splitLaps(repeated(twentyHz())));
    expect(bridged(clean)).toEqual([false, false, false]);
    const hole = ok(splitLaps(repeated(without(twentyHz(), 3000, 3001))));
    expect(bridgedSamples(hole)).toEqual([0, 2, 0]);
  });

  it("a gap of 1 s is marked, a longer one still breaks", () => {
    // 150.00 to 150.90 missing (19 samples): 149.95 to 150.95 is 1 s, and the
    // limit is inclusive.
    const second = ok(splitLaps(without(twentyHz(), 3000, 3018)));
    expect(bridged(second)).toEqual([false, true, false]);
    expect(bridgedSamples(second)).toEqual([0, 19, 0]);
    // One more missing makes it 1.05 s, so the lap is dropped, not marked.
    const longer = ok(splitLaps(without(twentyHz(), 3000, 3019)));
    expect(bridged(longer)).toEqual([false, false]);
    expect(reasons(longer.dropped)).toEqual([
      "no_start_crossing",
      "time_gap",
      "time_gap",
      "no_end_crossing",
    ]);
  });
});

describe("lapTrace", () => {
  it("constant speed: time at distance is exact (legacy grid test, rewritten)", () => {
    // 100 s at constant speed, so time at distance x is 100 x.
    // Five grid points: 0, 0.25, 0.5, 0.75, 1 -> 0, 25, 50, 75, 100 s.
    const lap = lapAt(ok(splitLaps(constantSamples({ endS: 230 }))), 0);
    const trace = lapTrace(lap, 5);
    expect(trace.distance).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expectAllClose(trace.timeS, [0, 25, 50, 75, 100]);
    expect(trace.timeS[4]).toBe(lap.lapTimeS);
    expect(trace.speed).toEqual([50, 50, 50, 50, 50]);
    expect(trace.throttle).toEqual([1, 1, 1, 1, 1]);
    expect(trace.brake).toEqual([0, 0, 0, 0, 0]);
  });

  it("has exactly the requested grid length (legacy test, kept)", () => {
    const lap = lapAt(ok(splitLaps(constantSamples({ endS: 230 }))), 0);
    expect(lapTrace(lap, 100).timeS).toHaveLength(100);
    expect(lapTrace(lap).distance).toHaveLength(501);
    expect(distanceGrid(3)).toEqual([0, 0.5, 1]);
  });

  it("rejects a grid under two points", () => {
    const lap = lapAt(ok(splitLaps(constantSamples({ endS: 230 }))), 0);
    expect(() => lapTrace(lap, 1)).toThrow(RangeError);
    expect(() => distanceGrid(2.5)).toThrow(RangeError);
  });

  it("clamps distance outside 0..1 and refuses a lap without points", () => {
    const lap = lapAt(ok(splitLaps(constantSamples({ endS: 230 }))), 0);
    expect(pointAtDistance(lap, -0.1).timeS).toBe(0);
    expect(pointAtDistance(lap, 1.5).timeS).toBe(lap.lapTimeS);
    expect(() => pointAtDistance({ ...lap, points: [] }, 0.5)).toThrow(
      RangeError,
    );
  });
});

describe("lapDelta", () => {
  it("identical laps: zero everywhere (legacy test, kept)", () => {
    const lap = lapAt(ok(splitLaps(constantSamples({ endS: 230 }))), 0);
    const trace = lapTrace(lap, 11);
    const delta = lapDelta(trace, trace);
    expect(delta.deltaS).toEqual(Array.from({ length: 11 }, () => 0));
    expect(delta.finalDeltaS).toBe(0);
  });

  it("a lap 5 s slower in the second half (legacy test, exact values)", () => {
    // Two halves of 2250 m. Slow lap: 45 s then 50 s = 95 s. Reference:
    // 45 s then 45 s = 90 s. The legacy test only checked "about 5" at the
    // end. On a grid of 0, 0.25, 0.5, 0.75, 1:
    //   slow:      0, 22.5, 45, 70,   95
    //   reference: 0, 22.5, 45, 67.5, 90
    //   delta:     0, 0,    0,  2.5,  5
    const samples = samplesFromLegs(
      [
        { from: 0.9, to: 1, durationS: 9 },
        ...lapLegs(1, [45, 50]),
        ...lapLegs(2, [45, 45]),
        { from: 3, to: 3.1, durationS: 9 },
      ],
      0.25,
    );
    const split = ok(splitLaps(samples));
    const slow = lapTrace(lapAt(split, 0), 5);
    const reference = lapTrace(lapAt(split, 1), 5);
    const delta = lapDelta(slow, reference);
    expectAllClose(delta.deltaS, [0, 0, 0, 2.5, 5]);
    expect(delta.finalDeltaS).toBeCloseTo(5, 9);
    expect(delta.lap).toBe(2);
    expect(delta.referenceLap).toBe(3);
    // The other way round, the same numbers negative.
    expectAllClose(lapDelta(reference, slow).deltaS, [0, 0, 0, -2.5, -5]);
  });

  it("rejects traces on different grids", () => {
    const lap = lapAt(ok(splitLaps(constantSamples({ endS: 230 }))), 0);
    expect(() => lapDelta(lapTrace(lap, 5), lapTrace(lap, 6))).toThrow(
      RangeError,
    );
  });

  it("picks the fastest lap, earliest on a tie", () => {
    const split = ok(splitLaps(threeLapSamples()));
    expect(bestLapIndex(split.laps)).toBe(1);
    const lap = lapAt(split, 0);
    expect(bestLapIndex([lap, { ...lap }])).toBe(0);
    expect(bestLapIndex([])).toBeNull();
  });
});

describe("sectorBoundaries", () => {
  it("equal sectors from a count", () => {
    expect(sectorBoundaries()).toEqual([0, 1 / 3, 2 / 3, 1]);
    expect(sectorBoundaries(1)).toEqual([0, 1]);
    expect(sectorBoundaries(4)).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });

  it("given interior boundaries", () => {
    expect(sectorBoundaries([0.25, 0.6])).toEqual([0, 0.25, 0.6, 1]);
    expect(sectorBoundaries([])).toEqual([0, 1]);
  });

  it("null for anything that is not strictly increasing inside (0, 1)", () => {
    for (const spec of [
      0,
      -1,
      1.5,
      [0],
      [1],
      [0.5, 0.4],
      [0.3, 0.3],
      [Number.NaN],
    ]) {
      expect(sectorBoundaries(spec)).toBeNull();
    }
  });
});

describe("sectorSplits", () => {
  // A hand-written lap, sampled by hand. Options let it be sparse.
  const sparse = {
    minSamplesPerLap: 2,
    maxDistanceStep: 0.4,
    maxSampleGapS: 30,
  };

  it("sector times from boundary samples (legacy test, kept)", () => {
    // The line falls on the samples at t = 10 and t = 80 (each reads 0.0
    // right after 0.9 or 0.75). Half-way is the sample at t = 35.
    // Sector 1: 35 - 10 = 25 s. Sector 2: 80 - 35 = 45 s.
    const samples: LapSample[] = [
      [0, 0.9],
      [10, 0],
      [20, 0.25],
      [35, 0.5],
      [55, 0.75],
      [80, 0],
      [85, 0.05],
    ].map(([t, d], i) => ({
      SessionTime: t ?? 0,
      Lap: i < 1 ? 1 : i < 5 ? 2 : 3,
      LapDistPct: d ?? 0,
      Speed: 40,
      Throttle: 1,
      Brake: 0,
    }));
    const lap = lapAt(ok(splitLaps(samples, sparse)), 0);
    expect(lap.lapTimeS).toBe(70);
    const splits = sectorSplits(lap, [0, 0.5, 1]);
    expect(splits.map((split) => split.timeS)).toEqual([25, 45]);
  });

  it("entry, minimum and exit speed (legacy test, kept, in m/s)", () => {
    // Line at t = 10 and t = 85. Speeds by distance:
    //   0.0: 41, 0.1: 39, 0.2: 28, 0.3: 33, 0.4: 36, 0.5: 36, 0.75: 40.
    // Sector 1 (0 to 0.5): entry 41, minimum 28, exit 36, 40 - 10 = 30 s.
    // Sector 2 (0.5 to 1): entry 36, minimum 36, exit 41 (the speed at the
    // finish crossing, which is the t = 85 sample), 85 - 40 = 45 s.
    const rows: [number, number, number][] = [
      [0, 0.9, 40],
      [10, 0, 41],
      [15, 0.1, 39],
      [22, 0.2, 28],
      [28, 0.3, 33],
      [34, 0.4, 36],
      [40, 0.5, 36],
      [60, 0.75, 40],
      [85, 0, 41],
      [90, 0.05, 41],
    ];
    const samples = rows.map(([t, d, speed]) => ({
      SessionTime: t,
      Lap: 1,
      LapDistPct: d,
      Speed: speed,
      Throttle: 1,
      Brake: 0,
    }));
    const lap = lapAt(ok(splitLaps(samples, sparse)), 0);
    const [first, second] = sectorSplits(lap, [0, 0.5, 1]);
    expect(first).toEqual({
      sector: 0,
      startDistance: 0,
      endDistance: 0.5,
      timeS: 30,
      entrySpeed: 41,
      minSpeed: 28,
      exitSpeed: 36,
    });
    expect(second).toMatchObject({
      timeS: 45,
      entrySpeed: 36,
      minSpeed: 36,
      exitSpeed: 41,
    });
  });

  it("a boundary between samples is interpolated, so sectors add up", () => {
    // 90 s at constant speed, sampled every 0.4 s from progress 0.9, so the
    // line is at t = 9 (not a sample: 8.8 and 9.2 are). The sector-1 end is
    // at t = 39, between 38.8 and 39.2. Interpolated: 30, 30, 30.
    // The legacy calculateSplits timed a sector from its first to its last
    // sample inside, so it lost the slice of time on either side of every
    // boundary and its sectors added up to less than the lap.
    const lap = lapAt(
      ok(
        splitLaps(
          constantSamples({
            lapTimeS: 90,
            dt: 0.4,
            startProgress: 0.9,
            endS: 120,
          }),
        ),
      ),
      0,
    );
    expect(lap.startSessionTimeS).toBeCloseTo(9, 9);
    const splits = sectorSplits(lap, sectorBoundaries(3) ?? []);
    expectAllClose(
      splits.map((split) => split.timeS),
      [30, 30, 30],
    );
    const total = splits.reduce((sum, split) => sum + split.timeS, 0);
    expect(total).toBeCloseTo(lap.lapTimeS, 9);
  });

  it("rejects a boundary list that does not run from 0 to 1", () => {
    const lap = lapAt(ok(splitLaps(constantSamples({ endS: 230 }))), 0);
    expect(() => sectorSplits(lap, [0.1, 1])).toThrow(RangeError);
    expect(() => sectorSplits(lap, [0, 0.6, 0.5, 1])).toThrow(RangeError);
    expect(() => sectorSplits(lap, [0])).toThrow(RangeError);
  });
});

describe("analyzeSectors, three laps", () => {
  it("sector times, best per sector and the theoretical best", () => {
    // From threeLapSamples:
    //   A: 30,    30,   30  = 90
    //   B: 30,    29.5, 30  = 89.5
    //   C: 29.75, 30.5, 30  = 90.25
    // Best sector 1 is C (29.75), sector 2 is B (29.5), sector 3 is a
    // three-way tie at 30, so the earliest, A.
    // Theoretical best: 29.75 + 29.5 + 30 = 89.25.
    const split = ok(splitLaps(threeLapSamples()));
    const result = analyzeSectors(split.laps);
    if (result.status !== "ok") {
      throw new Error("expected sectors");
    }
    expect(result.boundaries).toEqual([0, 1 / 3, 2 / 3, 1]);
    expectAllClose(
      result.laps.map((lap) => lap.lapTimeS),
      [90, 89.5, 90.25],
    );
    const times = result.laps.map((lap) => lap.splits.map((s) => s.timeS));
    expectAllClose(times[0] ?? [], [30, 30, 30]);
    expectAllClose(times[1] ?? [], [30, 29.5, 30]);
    expectAllClose(times[2] ?? [], [29.75, 30.5, 30]);
    expect(result.best.map((best) => best.lapIndex)).toEqual([2, 1, 0]);
    expect(result.best.map((best) => best.lap)).toEqual([4, 3, 2]);
    expectAllClose(
      result.best.map((best) => best.timeS),
      [29.75, 29.5, 30],
    );
    expect(result.theoreticalBestS).toBeCloseTo(89.25, 9);
  });

  it("given boundaries instead of a count", () => {
    // Lap B with one boundary at 0.5: sector 1 is 30 s plus half of the
    // 29.5 s sector 2 = 44.75 s, sector 2 is 14.75 + 30 = 44.75 s.
    const split = ok(splitLaps(threeLapSamples()));
    const result = analyzeSectors(split.laps, [0.5]);
    if (result.status !== "ok") {
      throw new Error("expected sectors");
    }
    expectAllClose(
      result.laps[1]?.splits.map((s) => s.timeS) ?? [],
      [44.75, 44.75],
    );
  });

  it("insufficient data with no laps or a bad spec", () => {
    expect(analyzeSectors([])).toMatchObject({
      status: "insufficient_data",
      reasons: ["no_complete_lap"],
    });
    const split = ok(splitLaps(threeLapSamples()));
    expect(analyzeSectors(split.laps, 0)).toMatchObject({
      status: "insufficient_data",
      reasons: ["invalid_input"],
    });
  });
});

describe("compareSectors (legacy compareSplits tests, kept)", () => {
  function splits(times: number[]): SectorSplit[] {
    return times.map((timeS, sector) => ({
      sector,
      startDistance: 0,
      endDistance: 1,
      timeS,
      entrySpeed: 0,
      minSpeed: 0,
      exitSpeed: 0,
    }));
  }

  it("deltas by sector", () => {
    // 30 - 28 = 2, 40 - 38 = 2.
    const deltas = compareSectors(splits([30, 40]), splits([28, 38]));
    expect(deltas.map((delta) => delta.deltaS)).toEqual([2, 2]);
    // A tie for most time lost marks the earliest only.
    expect(deltas.map((delta) => delta.weakest)).toEqual([true, false]);
  });

  it("marks the sector that lost the most time", () => {
    // +2, +7, -1: sector 2 (index 1) is the weakest.
    const deltas = compareSectors(splits([30, 45, 25]), splits([28, 38, 26]));
    expect(deltas.map((delta) => delta.deltaS)).toEqual([2, 7, -1]);
    expect(
      deltas.filter((delta) => delta.weakest).map((d) => d.sector),
    ).toEqual([1]);
  });

  it("no weakest sector when every sector gained, and missing sectors skipped", () => {
    const deltas = compareSectors(splits([27, 37, 20]), splits([28, 38]));
    expect(deltas.map((delta) => delta.deltaS)).toEqual([-1, -1]);
    expect(deltas.some((delta) => delta.weakest)).toBe(false);
  });
});

describe("analyzeLaps", () => {
  it("best lap, delta to best and sectors from one recording", () => {
    // threeLapSamples: A 90, B 89.5, C 90.25. B is the best lap.
    // A against B on 7 grid points (0, 1/6, 1/3, 1/2, 2/3, 5/6, 1):
    //   A at constant speed: 0, 15, 30, 45, 60, 75, 90
    //   B: sectors 1 and 3 at A's pace, sector 2 in 29.5 s, so
    //      at 1/2 it is 30 + 29.5 / 2 = 44.75, at 2/3 59.5, at 5/6 74.5:
    //      0, 15, 30, 44.75, 59.5, 74.5, 89.5
    //   delta: 0, 0, 0, 0.25, 0.5, 0.5, 0.5
    // C against B: C is 0.25 s up after sector 1, 0.75 s down after
    // sector 2 (60.25 vs 59.5), and ends 0.75 s down.
    const result = analyzeLaps(threeLapSamples(), { gridPoints: 7 });
    if (result.status !== "ok") {
      throw new Error("expected analysis");
    }
    expect(result.laps).toHaveLength(3);
    expect(reasons(result.dropped)).toEqual([
      "no_start_crossing",
      "no_end_crossing",
    ]);
    expectAllClose(
      result.laps.map((lap) => lap.startSessionTimeS),
      [9, 99, 188.5],
    );
    expect(result.bestLapIndex).toBe(1);
    expect(result.traces).toHaveLength(3);
    expect(result.traces[0]?.timeS).toHaveLength(7);
    expectAllClose(
      result.traces[1]?.timeS ?? [],
      [0, 15, 30, 44.75, 59.5, 74.5, 89.5],
    );
    expectAllClose(
      result.deltas[0]?.deltaS ?? [],
      [0, 0, 0, 0.25, 0.5, 0.5, 0.5],
    );
    expect(result.deltas[0]?.finalDeltaS).toBeCloseTo(0.5, 9);
    expect(result.deltas[1]?.deltaS).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(result.deltas[2]?.deltaS[2]).toBeCloseTo(-0.25, 9);
    expect(result.deltas[2]?.deltaS[4]).toBeCloseTo(0.75, 9);
    expect(result.deltas[2]?.finalDeltaS).toBeCloseTo(0.75, 9);
    expect(result.sectors.theoreticalBestS).toBeCloseTo(89.25, 9);
  });

  it("uses the default grid and three sectors", () => {
    const result = analyzeLaps(threeLapSamples());
    if (result.status !== "ok") {
      throw new Error("expected analysis");
    }
    expect(result.traces[0]?.distance).toHaveLength(501);
    expect(result.sectors.boundaries).toHaveLength(4);
  });

  it("passes insufficient data through and rejects bad options", () => {
    expect(analyzeLaps([])).toMatchObject({ reasons: ["no_samples"] });
    expect(analyzeLaps(threeLapSamples(), { gridPoints: 1 })).toMatchObject({
      reasons: ["invalid_input"],
    });
    expect(
      analyzeLaps(threeLapSamples(), { sectors: [0.7, 0.2] }),
    ).toMatchObject({ reasons: ["invalid_input"] });
    expect(
      analyzeLaps(constantSamples({ startProgress: 0.1, endS: 80 })),
    ).toMatchObject({ reasons: ["no_complete_lap"] });
  });
});
