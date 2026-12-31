import type { TrackOutlinePayload } from "@pitcrew/protocol";
import { describe, expect, it } from "vitest";
import {
  besideTrack,
  circleShape,
  isOutlineOf,
  outlineShape,
} from "./track-shape";

/** 1000 m east to west, 500 m north to south, from the south-west corner. */
const box: TrackOutlinePayload["points"] = [
  [0, 0],
  [1000, 0],
  [1000, 500],
  [0, 500],
];

describe("outlineShape", () => {
  it("fits the track in the margin, centered, with north at the top", () => {
    expect(outlineShape(box, 400, 50)).toEqual([
      [50, 275],
      [350, 275],
      [350, 125],
      [50, 125],
    ]);
  });
});

describe("isOutlineOf", () => {
  const outline = { trackId: 7, configName: "Grand Prix", points: box };
  const track = { name: "T", id: 7, configName: "Grand Prix", lengthMeters: 1 };
  it.each([
    [{}, true],
    [{ id: 8 }, false],
    [{ configName: "National" }, false],
    [{ configName: "" }, true],
  ])("with the track on screen changed by %j is %s", (change, expected) => {
    expect(isOutlineOf(outline, { ...track, ...change })).toBe(expected);
  });
});

describe("besideTrack", () => {
  const dot = { halfWidth: 0, halfHeight: 0 };

  it("stays outside a ring", () => {
    const ring = circleShape(400, 100);
    for (let pct = 0; pct < 1; pct += 0.05) {
      const [outer, inner] = besideTrack(ring, pct, dot, 20);
      expect(Math.hypot(outer.x - 200, outer.y - 200)).toBeCloseTo(120, 0);
      expect(Math.hypot(inner.x - 200, inner.y - 200)).toBeCloseTo(80, 0);
    }
  });

  it("measures the room from the word's box, not its middle", () => {
    const road = Array.from({ length: 100 }, (_, i): [number, number] =>
      i < 50 ? [100, i * 6] : [160, (99 - i) * 6],
    );
    // 30 px wide and 3 px off the line: it ends 27 px short of the other side.
    const word = { halfWidth: 15, halfHeight: 5 };
    const [, between] = besideTrack(road, 0.25, word, 3);
    expect(between.x).toBeCloseTo(118, 5);
    expect(between.room).toBeCloseTo(3, 5);
    const wide = { halfWidth: 40, halfHeight: 5 };
    expect(besideTrack(road, 0.25, wide, 3)[1].room).toBe(0);
  });

  it("takes the side away from a stretch that runs close by", () => {
    // A hairpin: out along y = 100, back along y = 130.
    const points = Array.from({ length: 100 }, (_, i): [number, number] =>
      i < 50 ? [i * 6, 100] : [(99 - i) * 6, 130],
    );
    const [out, between] = besideTrack(points, 0.25, dot, 20);
    expect(out.y).toBeCloseTo(80, 5);
    expect(out.room).toBeCloseTo(20, 5);
    expect(between.room).toBeCloseTo(10, 5);
    expect(besideTrack(points, 0.75, dot, 20)[0].y).toBeCloseTo(150, 5);
  });
});
