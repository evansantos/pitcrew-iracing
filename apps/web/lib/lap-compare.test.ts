import { type RecordedLap, splitLaps } from "@pitcrew/core";
import type { RawSdkFrame } from "@pitcrew/protocol";
import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  analyzeLoadedLap,
  compareLaps,
  deltaChartData,
  deltaRange,
  type LoadedLapAnalysis,
} from "./lap-compare";
import { live } from "./live/test-fixtures";
import { loadLapFrames } from "./replay";
import { lapLoad } from "./replay-test-fixtures";

/**
 * Hand-checked against the shape of core's goldens:
 * - Lap 3: 30 + 30 + 30 = 90 s.
 * - Lap 4: 30 + 29.5 + 30 = 89.5 s, faster only in sector 2.
 */
const LAP_3 = lapLoad(3, [30, 30, 30]);
const LAP_4 = lapLoad(4, [30, 29.5, 30], 300);

function okLap(analysis: LoadedLapAnalysis) {
  if (analysis.status !== "ok") {
    throw new Error(`expected a lap, got ${analysis.reason}`);
  }
  return analysis.lap;
}

describe("analyzeLoadedLap", () => {
  it("finds the loaded lap line to line with the neighbours' frames", () => {
    const lap = okLap(analyzeLoadedLap(LAP_3, 3));
    expect(lap.lap).toBe(3);
    expect(lap.lapTimeS).toBeCloseTo(90, 9);
    // The line crossing is the first frame with Lap 3, at 100 + 9 s.
    expect(lap.startSessionTimeS).toBeCloseTo(109, 9);
  });

  it("can't place the line from a lap's own frames alone", () => {
    expect(analyzeLoadedLap({ ...LAP_3, before: [], after: [] }, 3)).toEqual({
      status: "unavailable",
      reason: "no_start_crossing",
    });
  });

  it("says the recording ended when the next lap never came", () => {
    expect(analyzeLoadedLap({ ...LAP_3, after: [] }, 3)).toEqual({
      status: "unavailable",
      reason: "no_end_crossing",
    });
  });

  it("says the lap was cut short, not that the recording ended (EVA-81)", () => {
    // A truncated read stops partway through the lap, so core sees no end
    // line. The reason is the truncation, not the end of the recording.
    const cut = { ...LAP_3, frames: LAP_3.frames.slice(0, 200), after: [] };
    expect(analyzeLoadedLap({ ...cut, truncated: true }, 3)).toEqual({
      status: "unavailable",
      reason: "truncated",
    });
    expect(analyzeLoadedLap({ ...cut, truncated: false }, 3)).toEqual({
      status: "unavailable",
      reason: "no_end_crossing",
    });
    // Truncation never hides a reason it did not cause.
    expect(
      analyzeLoadedLap({ ...cut, before: [], truncated: true }, 3),
    ).toEqual({ status: "unavailable", reason: "no_start_crossing" });
  });

  it("says why when there is too little to split", () => {
    expect(analyzeLoadedLap({ before: [], frames: [], after: [] }, 3)).toEqual({
      status: "unavailable",
      reason: "no_samples",
    });
  });

  it("reports a gap in the recording", () => {
    const frames = LAP_3.frames.map((frame, index) =>
      index >= 100 ? { ...frame, SessionTime: frame.SessionTime + 5 } : frame,
    );
    const after = LAP_3.after.map((frame) => ({
      ...frame,
      SessionTime: frame.SessionTime + 5,
    }));
    expect(analyzeLoadedLap({ ...LAP_3, frames, after }, 3)).toEqual({
      status: "unavailable",
      reason: "time_gap",
    });
  });
});

describe("analyzeLoadedLap with a bad frame", () => {
  it("keeps the lap when the bad frame is past its finish line", () => {
    const after = LAP_3.after.map((frame, index) =>
      index === 20 ? { ...frame, Speed: Number.NaN } : frame,
    );
    const lap = okLap(analyzeLoadedLap({ ...LAP_3, after }, 3));
    expect(lap.lapTimeS).toBeCloseTo(90, 9);
  });

  it("keeps the lap across one bad frame inside it (EVA-81)", () => {
    // Frames are 0.25 s apart, so one bad frame leaves a 0.5 s hole, inside
    // core's 1 s limit. Core skips it and the lap time is unchanged. The
    // lap is marked bridged (EVA-87).
    const frames = LAP_3.frames.map((frame, index) =>
      index === 100 ? { ...frame, Speed: Number.NaN } : frame,
    );
    const lap = okLap(analyzeLoadedLap({ ...LAP_3, frames }, 3));
    expect(lap.lapTimeS).toBeCloseTo(90, 9);
    expect(lap.bridged).toBe(true);
    expect(lap.bridgedSamples).toBe(1);
  });

  it("does not bridge a LapDistPct -1 blip (EVA-87)", () => {
    // -1 is iRacing's out-of-world reading. Even one frame is a break, so a
    // nearby reset cannot be interpolated into a lap.
    const frames = LAP_3.frames.map((frame, index) =>
      index === 100 ? { ...frame, LapDistPct: -1 } : frame,
    );
    expect(analyzeLoadedLap({ ...LAP_3, frames }, 3)).toEqual({
      status: "unavailable",
      reason: "invalid_sample",
    });
  });

  it("keeps the lap when the bad frame sits on its start line (EVA-81)", () => {
    // The lap's first frame is on the line. Without it, the crossing is
    // interpolated between the lap before's last frame and the lap's second
    // frame, both at the same pace, so it still lands at 109 s.
    const frames = LAP_3.frames.map((frame, index) =>
      index === 0 ? { ...frame, Speed: Number.NaN } : frame,
    );
    const lap = okLap(analyzeLoadedLap({ ...LAP_3, frames }, 3));
    expect(lap.startSessionTimeS).toBeCloseTo(109, 9);
    expect(lap.lapTimeS).toBeCloseTo(90, 9);
  });

  it("says bad frames broke the lap when they leave a long hole", () => {
    // Six bad frames in a row: the good frames either side are 1.75 s
    // apart, over core's 1 s limit. EVA-81 changed this test from one bad
    // frame, which now bridges.
    const frames = LAP_3.frames.map((frame, index) =>
      index >= 100 && index <= 105 ? { ...frame, LapDistPct: -1 } : frame,
    );
    expect(analyzeLoadedLap({ ...LAP_3, frames }, 3)).toEqual({
      status: "unavailable",
      reason: "invalid_sample",
    });
  });
});

describe("a recorded lap read from the server (EVA-100)", () => {
  /**
   * A lap the way the replay page gets it: a JSON page of the recorded
   * frames, each one checked by the API client, then cut down to the lap and
   * 40 frames of each neighbour.
   */
  async function readLap(recording: readonly RawSdkFrame[], lap: number) {
    const frames = recording.map((payload, seq) => ({
      ...live("relay.raw_frame", seq),
      payload,
    }));
    const api = createApiClient({
      baseUrl: "https://api.pit.example",
      getToken: async () => "t",
      fetch: (async () =>
        new Response(JSON.stringify({ frames, nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    return okLap(
      analyzeLoadedLap(await loadLapFrames(api, "session-1", lap), lap),
    );
  }

  /** `missing` are positions in lap 3's own frames that were never recorded. */
  function readLap3(missing: readonly number[]) {
    return readLap(
      [
        ...LAP_3.before,
        ...LAP_3.frames.filter((_, index) => !missing.includes(index)),
        ...LAP_3.after,
      ],
      3,
    );
  }

  it("marks the lap when frames are missing from a short gap", async () => {
    // Frames are 0.25 s apart, so two missing leave a step of 0.75 s: three
    // intervals, inside core's 1 s limit.
    const lap = await readLap3([100, 101]);
    expect(lap.lapTimeS).toBeCloseTo(90, 9);
    expect(lap.bridged).toBe(true);
    expect(lap.bridgedSamples).toBe(2);
  });

  it("does not mark the same lap with every frame there", async () => {
    const lap = await readLap3([]);
    expect(lap.lapTimeS).toBeCloseTo(90, 9);
    expect(lap.bridged).toBe(false);
    expect(lap.bridgedSamples).toBe(0);
  });

  /**
   * The missing frames on laps 3 and 4, 20 s each, from a recording with a
   * frame at each of `ticks` (60 a second). Lap 3 starts at tick 0 and the
   * line between the two laps is at tick 1200. `core` is the whole recording
   * split at once, `page` is each lap loaded on its own.
   */
  async function missingFrames(ticks: readonly number[]) {
    const base = live("relay.raw_frame", 0).payload;
    const recording = ticks.map((tick) => {
      const progress = 3 + tick / 1200;
      const whole = Math.floor(progress);
      return {
        ...base,
        SessionTime: 100 + tick / 60,
        Lap: whole,
        LapDistPct: progress - whole,
      };
    });
    const split = splitLaps(recording);
    if (split.status !== "ok") {
      throw new Error("expected laps");
    }
    const laps = [await readLap(recording, 3), await readLap(recording, 4)];
    const count = (lap: RecordedLap) => {
      expect(lap.bridged).toBe(lap.bridgedSamples > 0);
      return lap.bridgedSamples;
    };
    return { core: split.laps.map(count), page: laps.map(count) };
  }

  /** Ticks `from` to `to`, `step` apart. */
  function ticks(from: number, to: number, step: number): number[] {
    return Array.from(
      { length: Math.floor((to - from) / step) + 1 },
      (_, i) => from + i * step,
    );
  }

  it("marks both laps for a gap across the line, loaded alone or together", async () => {
    // 20 Hz throughout. 1194 to 1206 are missing (5 frames), so the step over
    // the line is 1191 to 1209: 18 ticks, six intervals.
    expect(
      await missingFrames([...ticks(-240, 1191, 3), ...ticks(1209, 2640, 3)]),
    ).toEqual({ core: [5, 5], page: [5, 5] });
  });

  it("gives the same answer where the frame rate changes at the line", async () => {
    // 60 Hz up to the line, 20 Hz after it. The step over the line has 20
    // steps of 1 tick before it and 20 of 3 after it, and is longer than
    // both, so the middle one of the 41 is a 3: the 20 Hz interval.
    // 1197 to 1203 is 6 ticks (0.1 s), two intervals: one frame missing, so
    // neither lap is marked.
    expect(
      await missingFrames([...ticks(-240, 1197, 1), ...ticks(1203, 2640, 3)]),
    ).toEqual({ core: [0, 0], page: [0, 0] });
    // 1194 to 1206 is 12 ticks (0.2 s), four intervals: three frames missing,
    // so both are.
    expect(
      await missingFrames([...ticks(-240, 1194, 1), ...ticks(1206, 2640, 3)]),
    ).toEqual({ core: [3, 3], page: [3, 3] });
  });
});

describe("compareLaps", () => {
  const comparison = compareLaps(
    okLap(analyzeLoadedLap(LAP_3, 3)),
    okLap(analyzeLoadedLap(LAP_4, 4)),
  );

  it("gives the delta along the lap, positive where the selected lap is slower", () => {
    const { delta } = comparison;
    expect(delta.lap).toBe(3);
    expect(delta.referenceLap).toBe(4);
    expect(delta.distance).toHaveLength(501);
    // 30% of the lap: both laps 27 s in.
    expect(delta.deltaS[150]).toBeCloseTo(0, 9);
    // Halfway: 45 s against 30 + 14.75 = 44.75 s.
    expect(delta.deltaS[250]).toBeCloseTo(0.25, 9);
    expect(delta.deltaS[500]).toBeCloseTo(0.5, 9);
    expect(delta.finalDeltaS).toBeCloseTo(0.5, 9);
  });

  it("lists sector times and marks where the selected lap lost the most", () => {
    expect(comparison.lapTimeS).toBeCloseTo(90, 9);
    expect(comparison.compareLapTimeS).toBeCloseTo(89.5, 9);
    expect(comparison.sectors.map((row) => row.sector)).toEqual([0, 1, 2]);
    const expected = [
      [30, 30, 0],
      [30, 29.5, 0.5],
      [30, 30, 0],
    ];
    comparison.sectors.forEach((row, index) => {
      const [time, compareTime, delta] = expected[index] ?? [];
      expect(row.timeS).toBeCloseTo(time ?? Number.NaN, 9);
      expect(row.compareTimeS).toBeCloseTo(compareTime ?? Number.NaN, 9);
      expect(row.deltaS).toBeCloseTo(delta ?? Number.NaN, 9);
    });
    expect(comparison.sectors.map((row) => row.weakest)).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("marks no sector when the selected lap is faster everywhere", () => {
    const reversed = compareLaps(
      okLap(analyzeLoadedLap(LAP_4, 4)),
      okLap(analyzeLoadedLap(LAP_3, 3)),
    );
    expect(reversed.delta.finalDeltaS).toBeCloseTo(-0.5, 9);
    expect(reversed.sectors.some((row) => row.weakest)).toBe(false);
  });
});

describe("deltaChartData", () => {
  it("draws delta seconds against core's distance grid", () => {
    const delta = {
      lap: 3,
      referenceLap: 4,
      distance: [0, 0.5, 1],
      deltaS: [0, 0.25, 0.5],
      finalDeltaS: 0.5,
    };
    expect(deltaChartData(delta)).toEqual([
      [0, 0.5, 1],
      [0, 0.25, 0.5],
    ]);
  });
});

describe("deltaRange", () => {
  it("is symmetric around zero so the zero line sits in the middle", () => {
    expect(deltaRange(-0.2, 0.5)).toEqual([-0.5, 0.5]);
    expect(deltaRange(-1.5, 0.25)).toEqual([-1.5, 1.5]);
  });

  it("keeps a minimum height for laps that are nearly identical", () => {
    expect(deltaRange(0, 0)).toEqual([-0.1, 0.1]);
    expect(deltaRange(Number.NaN, Number.NaN)).toEqual([-0.1, 0.1]);
  });
});
