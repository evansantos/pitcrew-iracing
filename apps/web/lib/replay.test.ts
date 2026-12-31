import type { ApiLap, RawSdkFrame } from "@pitcrew/protocol";
import { describe, expect, it } from "vitest";
import type { FramePage, FrameQuery } from "./api";
import { live } from "./live/test-fixtures";
import {
  cachedLapLoader,
  FRAME_PAGE_LIMIT,
  framesOfLap,
  indexAtOrBefore,
  inputChartData,
  interpolateAt,
  LAP_CACHE_SIZE,
  lapTrace,
  loadLapFrames,
  MAX_FRAME_PAGES,
  NEIGHBOUR_FRAMES,
  nextDefaultLap,
  replayLaps,
  speedChartData,
  stepPlayback,
} from "./replay";

const LAP_ID = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

function frame(overrides: Partial<RawSdkFrame>): RawSdkFrame {
  return { ...live("relay.raw_frame", 0).payload, ...overrides };
}

function message(overrides: Partial<RawSdkFrame>) {
  const base = live("relay.raw_frame", 0);
  return { ...base, payload: { ...base.payload, ...overrides } };
}

/** A lap with frames after it, so it has been stored to its end. */
const wholeLap = (lap: number) => ({
  frames: [frame({ Lap: lap })],
  before: [],
  after: Array.from({ length: NEIGHBOUR_FRAMES }, () =>
    frame({ Lap: lap + 1 }),
  ),
  truncated: false,
});

function apiLap(lapNumber: number, lapTimeSeconds: number): ApiLap {
  return {
    id: LAP_ID,
    lapNumber,
    lapTimeSeconds,
    fuelUsedLiters: null,
    isValid: true,
  };
}

describe("replayLaps", () => {
  it("maps each lap row to the frames of the lap that just ended", () => {
    expect(replayLaps([apiLap(3, 101.5), apiLap(2, 99.25)])).toEqual([
      { lap: 1, lapTimeSeconds: 99.25, isValid: true },
      { lap: 2, lapTimeSeconds: 101.5, isValid: true },
    ]);
  });

  it("drops a lap row 0 and repeated rows", () => {
    expect(
      replayLaps([apiLap(0, 10), apiLap(2, 90), apiLap(2, 95)]).map(
        (lap) => lap.lap,
      ),
    ).toEqual([1]);
  });
});

describe("nextDefaultLap", () => {
  const laps = [4, 5, 6, 7].map((lap) => ({
    lap,
    lapTimeSeconds: 90,
    isValid: true,
  }));

  it("opens the next lap when an early default lap has no frames", () => {
    expect(nextDefaultLap(laps, 4)).toBe(5);
    expect(nextDefaultLap(laps, 5)).toBe(6);
  });

  it("stops after the first few laps, at the last lap, and on an unknown lap", () => {
    expect(nextDefaultLap(laps, 6)).toBeNull();
    expect(nextDefaultLap(laps.slice(0, 2), 5)).toBeNull();
    expect(nextDefaultLap(laps, 9)).toBeNull();
  });
});

describe("loadLapFrames", () => {
  it("pages through one lap and keeps only its frames, by time", async () => {
    const queries: FrameQuery[] = [];
    const pages: FramePage[] = [
      {
        frames: [
          message({ Lap: 3, SessionTime: 9 }),
          message({ Lap: 4, SessionTime: 11 }),
          message({ Lap: 4, SessionTime: 10 }),
        ],
        nextCursor: "0:3",
      },
      {
        frames: [
          message({ Lap: 5, SessionTime: 13 }),
          message({ Lap: 4, SessionTime: 12 }),
        ],
        nextCursor: null,
      },
    ];
    const loaded = await loadLapFrames(
      {
        frames: async (_sessionId, query = {}) => {
          queries.push(query);
          const page = pages[queries.length - 1];
          if (page === undefined) {
            throw new Error("too many pages");
          }
          return page;
        },
      },
      "session-1",
      4,
    );
    expect(loaded.truncated).toBe(false);
    expect(loaded.frames.map((f) => f.SessionTime)).toEqual([10, 11, 12]);
    expect(loaded.before.map((f) => f.SessionTime)).toEqual([9]);
    expect(loaded.after.map((f) => f.SessionTime)).toEqual([13]);
    expect(queries).toEqual([
      {
        fromLap: 4,
        toLap: 4,
        neighbourFrames: NEIGHBOUR_FRAMES,
        limit: FRAME_PAGE_LIMIT,
        cursor: null,
      },
      {
        fromLap: 4,
        toLap: 4,
        neighbourFrames: NEIGHBOUR_FRAMES,
        limit: FRAME_PAGE_LIMIT,
        cursor: "0:3",
      },
    ]);
  });

  it("keeps only the neighbouring frames next to the lap", async () => {
    const previous = Array.from({ length: NEIGHBOUR_FRAMES + 5 }, (_, i) =>
      message({ Lap: 1, SessionTime: i }),
    );
    const next = Array.from({ length: NEIGHBOUR_FRAMES + 5 }, (_, i) =>
      message({ Lap: 3, SessionTime: 200 + i }),
    );
    const loaded = await loadLapFrames(
      {
        frames: async () => ({
          frames: [...previous, message({ Lap: 2, SessionTime: 100 }), ...next],
          nextCursor: null,
        }),
      },
      "session-1",
      2,
    );
    expect(loaded.before).toHaveLength(NEIGHBOUR_FRAMES);
    expect(loaded.before[0]?.SessionTime).toBe(5);
    expect(loaded.after).toHaveLength(NEIGHBOUR_FRAMES);
    expect(loaded.after.at(-1)?.SessionTime).toBe(200 + NEIGHBOUR_FRAMES - 1);
  });

  it("stops reading once enough of the next lap has arrived", async () => {
    let calls = 0;
    const loaded = await loadLapFrames(
      {
        frames: async () => {
          calls += 1;
          return {
            frames: Array.from({ length: NEIGHBOUR_FRAMES }, (_, i) =>
              message({ Lap: 1, SessionTime: i }),
            ),
            nextCursor: "0:40",
          };
        },
      },
      "session-1",
      0,
    );
    expect(calls).toBe(1);
    expect(loaded.truncated).toBe(false);
    expect(loaded.before).toEqual([]);
    expect(loaded.after).toHaveLength(NEIGHBOUR_FRAMES);
  });

  it("asks for lap 0 without a lap before it", async () => {
    const queries: FrameQuery[] = [];
    await loadLapFrames(
      {
        frames: async (_sessionId, query = {}) => {
          queries.push(query);
          return { frames: [], nextCursor: null };
        },
      },
      "session-1",
      0,
    );
    expect(queries[0]).toMatchObject({
      fromLap: 0,
      toLap: 0,
      neighbourFrames: NEIGHBOUR_FRAMES,
    });
  });

  it("stops after the page budget and says the lap was cut", async () => {
    let calls = 0;
    const loaded = await loadLapFrames(
      {
        frames: async () => {
          calls += 1;
          return {
            frames: [message({ Lap: 1, SessionTime: calls })],
            nextCursor: `0:${calls}`,
          };
        },
      },
      "session-1",
      1,
    );
    expect(calls).toBe(MAX_FRAME_PAGES);
    expect(loaded.truncated).toBe(true);
    expect(loaded.frames).toHaveLength(MAX_FRAME_PAGES);
  });
});

describe("cachedLapLoader", () => {
  it("reads a lap once and retries one that failed", async () => {
    const calls: number[] = [];
    let fail = true;
    const load = cachedLapLoader(async (lap) => {
      calls.push(lap);
      if (lap === 2 && fail) {
        fail = false;
        throw new Error("network");
      }
      return wholeLap(lap);
    });
    await load(1);
    await load(1);
    await expect(load(2)).rejects.toThrow("network");
    await load(2);
    expect(calls).toEqual([1, 2, 2]);
  });

  it("reads a lap again that had no frames while storage was down", async () => {
    const calls: number[] = [];
    let down = true;
    const load = cachedLapLoader(async (lap) => {
      calls.push(lap);
      return down
        ? { frames: [], before: [], after: [], truncated: false }
        : wholeLap(lap);
    });
    expect((await load(1)).frames).toEqual([]);
    await load(2);
    down = false;
    expect((await load(1)).frames).toHaveLength(1);
    await load(1);
    expect(calls).toEqual([1, 2, 1]);
  });

  it("reads a lap again when the recording had not got past its end yet", async () => {
    const reads: Record<number, number[]> = {
      // Lap 1: the first read finds 2 frames after it, the next one enough.
      1: [2, NEIGHBOUR_FRAMES],
      // Lap 2 was cut at the page budget, so reading it again changes nothing.
      2: [0],
    };
    const calls: number[] = [];
    const load = cachedLapLoader(async (lap) => {
      calls.push(lap);
      return {
        frames: [frame({ Lap: lap })],
        before: [],
        after: Array.from({ length: reads[lap]?.shift() ?? 0 }, () =>
          frame({ Lap: lap + 1 }),
        ),
        truncated: lap === 2,
      };
    });
    // Two views asking at once share one request.
    await Promise.all([load(1), load(1)]);
    expect(calls).toEqual([1]);
    expect((await load(1)).after).toHaveLength(NEIGHBOUR_FRAMES);
    await load(1);
    expect(calls).toEqual([1, 1]);
    await load(2);
    await load(2);
    expect(calls).toEqual([1, 1, 2]);
  });

  it(`keeps the ${LAP_CACHE_SIZE} most recently used laps`, async () => {
    const calls: number[] = [];
    const load = cachedLapLoader(async (lap) => {
      calls.push(lap);
      return wholeLap(lap);
    });
    for (let lap = 1; lap <= LAP_CACHE_SIZE; lap += 1) {
      await load(lap);
    }
    // Lap 1 is used again, so lap 2 is now the least recently used.
    await load(1);
    await load(LAP_CACHE_SIZE + 1);
    expect(calls).toHaveLength(LAP_CACHE_SIZE + 1);
    // Lap 2 was dropped and reads again; lap 1 and the rest are kept.
    await load(2);
    expect(calls.at(-1)).toBe(2);
    expect(calls).toHaveLength(LAP_CACHE_SIZE + 2);
    await load(1);
    await load(LAP_CACHE_SIZE + 1);
    expect(calls).toHaveLength(LAP_CACHE_SIZE + 2);
    // Reading lap 2 again dropped lap 3, the next least recently used.
    await load(3);
    expect(calls).toHaveLength(LAP_CACHE_SIZE + 3);
  });
});

describe("framesOfLap", () => {
  it("keeps one lap, sorted by session time", () => {
    const frames = [
      frame({ Lap: 2, SessionTime: 5 }),
      frame({ Lap: 1, SessionTime: 1 }),
      frame({ Lap: 2, SessionTime: 3 }),
    ];
    expect(framesOfLap(frames, 2).map((f) => f.SessionTime)).toEqual([3, 5]);
  });
});

describe("playback", () => {
  const times = [10, 10.1, 10.2, 10.3, 10.4];

  it("finds the last frame at or before a time", () => {
    expect(indexAtOrBefore(times, 9)).toBe(0);
    expect(indexAtOrBefore(times, 10)).toBe(0);
    expect(indexAtOrBefore(times, 10.25)).toBe(2);
    expect(indexAtOrBefore(times, 99)).toBe(4);
    expect(indexAtOrBefore([], 1)).toBe(0);
  });

  it("moves the clock by real time times the rate", () => {
    expect(stepPlayback(times, 10, 0.1, 1)).toEqual({
      time: 10.1,
      index: 1,
      ended: false,
    });
    const double = stepPlayback(times, 10, 0.1, 2);
    expect(double.index).toBe(2);
    expect(double.time).toBeCloseTo(10.2);
    const half = stepPlayback(times, 10, 0.1, 0.5);
    expect(half.index).toBe(0);
    expect(half.time).toBeCloseTo(10.05);
  });

  it("caps a long pause and stops at the last frame", () => {
    expect(stepPlayback(times, 10, 30, 1).time).toBeCloseTo(10.25);
    expect(stepPlayback(times, 10.3, 0.2, 4)).toEqual({
      time: 10.4,
      index: 4,
      ended: true,
    });
    expect(stepPlayback([], 0, 0.1, 1).ended).toBe(true);
  });
});

describe("lapTrace", () => {
  it("orders by distance and converts units", () => {
    const trace = lapTrace(
      [
        frame({ LapDistPct: 0.1, Speed: 10, Throttle: 1, Brake: 0 }),
        frame({ LapDistPct: 0.5, Speed: 20, Throttle: 0.25, Brake: 0.5 }),
      ],
      "metric",
    );
    expect(trace.distance).toEqual([0.1, 0.5]);
    expect(trace.speed[0]).toBeCloseTo(36);
    expect(trace.speed[1]).toBeCloseTo(72);
    expect(trace.throttle).toEqual([100, 25]);
    expect(trace.brake).toEqual([0, 50]);
    expect(
      lapTrace([frame({ LapDistPct: 0.1, Speed: 10 })], "imperial").speed[0],
    ).toBeCloseTo(22.37, 1);
  });

  it("cuts frames stamped with the wrong lap at the line", () => {
    const distances = [0.998, 0.999, 0.001, 0.2, 0.4, 0.6, 0.8, 0.999, 0.002];
    const trace = lapTrace(
      distances.map((LapDistPct, index) =>
        frame({ LapDistPct, SessionTime: index }),
      ),
      "metric",
    );
    expect(trace.distance).toEqual([0.001, 0.2, 0.4, 0.6, 0.8, 0.999]);
  });

  it("skips samples that do not move forward", () => {
    const trace = lapTrace(
      [0.1, 0.2, 0.2, 0.15, 0.3].map((LapDistPct) => frame({ LapDistPct })),
      "metric",
    );
    expect(trace.distance).toEqual([0.1, 0.2, 0.3]);
  });

  it("keeps an out lap that starts mid-track", () => {
    const trace = lapTrace(
      [0.85, 0.9, 0.95, 0.99].map((LapDistPct) => frame({ LapDistPct })),
      "metric",
    );
    expect(trace.distance).toEqual([0.85, 0.9, 0.95, 0.99]);
  });
});

describe("chart data", () => {
  const primary = {
    distance: [0, 0.5, 1],
    speed: [100, 200, 100],
    throttle: [100, 50, 0],
    brake: [0, 0, 80],
  };

  it("interpolates between samples and leaves gaps outside them", () => {
    expect(interpolateAt([0, 1], [0, 10], 0.25)).toBeCloseTo(2.5);
    expect(interpolateAt([0, 1], [0, 10], 1)).toBe(10);
    expect(interpolateAt([0.2, 1], [0, 10], 0.1)).toBeNull();
    expect(interpolateAt([], [], 0.1)).toBeNull();
  });

  it("puts the comparison lap on the selected lap's distances", () => {
    expect(speedChartData(primary, null)).toEqual([
      [0, 0.5, 1],
      [100, 200, 100],
    ]);
    const compare = {
      distance: [0.25, 0.75],
      speed: [120, 180],
      throttle: [],
      brake: [],
    };
    expect(speedChartData(primary, compare)).toEqual([
      [0, 0.5, 1],
      [100, 200, 100],
      [null, 150, null],
    ]);
  });

  it("charts throttle and brake together", () => {
    expect(inputChartData(primary)).toEqual([
      [0, 0.5, 1],
      [100, 50, 0],
      [0, 0, 80],
    ]);
  });
});
