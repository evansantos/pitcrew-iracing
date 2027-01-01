import { describe, expect, it } from "vitest";
import {
  initialOutlineState,
  OUTLINE_POINTS,
  type OutlineFrame,
  type OutlinePoint,
  pointOnOutline,
  stepOutline,
} from "./track-outline.js";
import {
  type Circuit,
  type CircuitName,
  circuit,
  type DriveOptions,
  driveLaps,
} from "./track-outline.race-gen.js";

function outlines(
  frames: readonly OutlineFrame[],
  lengthM: number,
): OutlinePoint[][] {
  const state = initialOutlineState();
  return frames.flatMap((frame) => {
    const outline = stepOutline(state, frame, lengthM);
    return outline === null ? [] : [outline];
  });
}

/** Farthest any point is from the center line at the same lap distance. */
function worstMeters(track: Circuit, outline: readonly OutlinePoint[]): number {
  // The outline starts at the car, which may cross the line off center.
  const [x0, y0] = track.at(0);
  return Math.max(
    ...outline.map(([x, y], i) => {
      const [realX, realY] = track.at(i / outline.length);
      return Math.hypot(x - (realX - x0), y - (realY - y0));
    }),
  );
}

const drive = (track: Circuit, options?: DriveOptions) =>
  outlines(driveLaps(track, options), track.lengthM);

describe("stepOutline", () => {
  it.each<[CircuitName, number]>([
    ["road", 20],
    ["eight", 20],
    ["oval", 20],
    ["road", 60],
    ["road", 10],
  ])("rebuilds the %s circuit from one lap at %i Hz", (name, hz) => {
    const track = circuit(name);
    const [outline, ...rest] = drive(track, { hz });
    expect(rest).toEqual([]);
    expect(outline).toHaveLength(OUTLINE_POINTS);
    // The driver wanders 3 m either side of the center line.
    expect(worstMeters(track, outline ?? [])).toBeLessThan(5);
  });

  it("draws north up and turns the way the car does", () => {
    const track = circuit("oval");
    const [outline = []] = drive(track, { wanderM: 0, slip: 0 });
    // East along the bottom straight, then north, then back west on top.
    expect(pointOnOutline(outline, 0.1)[0]).toBeGreaterThan(200);
    expect(pointOnOutline(outline, 0.5)[1]).toBeGreaterThan(400);
  });

  it("does not take a car's slide for the way it travels", () => {
    const track = circuit("road");
    const [outline = []] = drive(track, { slip: 0.3 });
    expect(worstMeters(track, outline)).toBeLessThan(5);
  });

  it("waits for a lap that starts at the line", () => {
    const track = circuit("road");
    const frames = driveLaps(track);
    const line = frames.findIndex((frame) => frame.LapDistPct < 0.1);
    expect(outlines(frames.slice(line + 5), track.lengthM)).toEqual([]);
  });

  /** Two laps, with something wrong in the first. The second must still count. */
  function spoiled(change: (frame: OutlineFrame, i: number) => OutlineFrame[]) {
    const track = circuit("road");
    const frames = driveLaps(track, { laps: 2 });
    expect(outlines(frames, track.lengthM)).toHaveLength(2);
    const found = outlines(
      frames.flatMap((frame, i) => (i < 1000 ? change(frame, i) : [frame])),
      track.lengthM,
    );
    for (const outline of found) {
      expect(worstMeters(track, outline)).toBeLessThan(5);
    }
    return found.length;
  }

  it.each<[string, (frame: OutlineFrame, i: number) => OutlineFrame[]]>([
    ["a gap in the data", (f, i) => (i > 500 && i < 530 ? [] : [f])],
    [
      "a visit to the pits",
      (f, i) => [i === 500 ? { ...f, OnPitRoad: true } : f],
    ],
    [
      "a frame without heading",
      (f, i) => [i === 500 ? { ...f, YawNorth: undefined } : f],
    ],
    [
      "a heading that is not a number",
      (f, i) => [i === 500 ? { ...f, YawNorth: Number.NaN } : f],
    ],
    [
      "three seconds off track",
      (f, i) => [i > 500 && i < 560 ? { ...f, PlayerTrackSurface: 0 } : f],
    ],
    [
      "a jump around the lap",
      (f, i) => [i === 500 ? { ...f, LapDistPct: 0.9 } : f],
    ],
    [
      "a path that doesn't close",
      (f, i) => [
        i > 400 && i < 460 ? { ...f, YawNorth: (f.YawNorth ?? 0) + 1 } : f,
      ],
    ],
    // The path still closes and has the right length.
    [
      "a stretch driven backwards",
      (f, i) => [
        i > 500 && f.LapDistPct > 0.2
          ? { ...f, LapDistPct: f.LapDistPct - 0.02 }
          : f,
      ],
    ],
    [
      "speed in the wrong unit",
      (f) => [{ ...f, VelocityX: (f.VelocityX ?? 0) * 3.6 }],
    ],
  ])("drops a lap with %s, and takes the next", (_name, change) => {
    expect(spoiled(change)).toBe(1);
  });

  it("keeps a lap with a repeated frame, lost frames or a short off", () => {
    expect(spoiled((frame) => [frame, frame])).toBe(2);
    expect(spoiled((frame, i) => (i % 7 === 0 ? [] : [frame]))).toBe(2);
    expect(
      spoiled((frame, i) => [
        i > 500 && i < 520 ? { ...frame, PlayerTrackSurface: 0 } : frame,
      ]),
    ).toBe(2);
  });

  it("drops a lap that skips a stretch of the track", () => {
    const track = circuit("road");
    const frames = driveLaps(track).map((frame) => ({
      ...frame,
      LapDistPct:
        frame.LapDistPct > 0.2 && frame.LapDistPct < 0.93
          ? frame.LapDistPct + 0.06
          : frame.LapDistPct,
    }));
    // Past the jump the numbers run on to the line, then stay there.
    const last = Math.max(...frames.map((frame) => frame.LapDistPct));
    let reached = 0;
    const steady = frames.map((frame, i) => {
      reached = i < 200 || frame.LapDistPct < 0.1 ? 0 : reached;
      reached = Math.max(reached, frame.LapDistPct);
      return { ...frame, LapDistPct: Math.min(reached, last) };
    });
    expect(outlines(steady, track.lengthM)).toEqual([]);
  });

  it("drops a lap that does not fit the track's length", () => {
    const track = circuit("road");
    const frames = driveLaps(track);
    expect(outlines(frames, track.lengthM * 1.04)).toHaveLength(1);
    expect(outlines(frames, track.lengthM * 1.1)).toEqual([]);
    expect(outlines(frames, track.lengthM * 0.9)).toEqual([]);
  });

  it.each([-7, 7])("takes a short oval driven %i m off its middle", (aside) => {
    // Half a mile. A lap that far in or out is 44 m, or 5.5%, off the length.
    const lengthM = 800;
    const radius = lengthM / (2 * Math.PI) + aside;
    const frames = Array.from({ length: 900 }, (_, i): OutlineFrame => {
      const progress = 0.95 + i / 800;
      return {
        SessionTime: i / 20,
        LapDistPct: progress % 1,
        YawNorth: 2 * Math.PI * progress,
        VelocityX: (2 * Math.PI * radius) / 40,
        VelocityY: 0,
      };
    });
    expect(outlines(frames, lengthM)).toHaveLength(1);
  });

  it("closes the outline when the heading drifts a little", () => {
    const track = circuit("road");
    const frames = driveLaps(track).map((frame, i) => ({
      ...frame,
      YawNorth: (frame.YawNorth ?? 0) + i * 1e-5,
    }));
    const [outline = []] = outlines(frames, track.lengthM);
    const [last, first] = [outline.at(-1), outline[0]];
    const seam = Math.hypot((last?.[0] ?? 0) - 0, (last?.[1] ?? 0) - 0);
    expect(first).toEqual([0, 0]);
    // One step of 400 along the road, and no more.
    expect(Math.abs(seam - track.lengthM / OUTLINE_POINTS)).toBeLessThan(1);
  });

  it("keeps a bounded path on a long lap at 60 Hz", () => {
    const track = circuit("road");
    const state = initialOutlineState();
    let longest = 0;
    for (const frame of driveLaps(track, { hz: 60, speedMps: 6 })) {
      stepOutline(state, frame, track.lengthM);
      longest = Math.max(longest, state.lap?.path.length ?? 0);
    }
    expect(longest).toBeGreaterThan(1000);
    expect(longest).toBeLessThan(4100);
  });
});

describe("pointOnOutline", () => {
  const square: OutlinePoint[] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];
  it.each([
    [0, [0, 0]],
    [0.125, [5, 0]],
    // The last side runs back to the first point.
    [0.875, [0, 5]],
    [1, [0, 0]],
  ] as const)("puts lap distance %f at %j", (pct, place) => {
    expect(pointOnOutline(square, pct)).toEqual(place);
  });
});
