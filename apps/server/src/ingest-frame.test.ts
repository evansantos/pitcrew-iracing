import { describe, expect, it } from "vitest";
import { assertCarIdxArraysAligned } from "./ingest-frame.js";

function aligned(length: number) {
  return {
    CarIdxLapDistPct: Array<number>(length).fill(-1),
    CarIdxPosition: Array<number>(length).fill(0),
    CarIdxOnPitRoad: Array<boolean>(length).fill(false),
    CarIdxLastLapTime: Array<number>(length).fill(-1),
  };
}

describe("assertCarIdxArraysAligned", () => {
  it("accepts a 64-slot frame whose CarIdx arrays match", () => {
    expect(() => assertCarIdxArraysAligned(aligned(64))).not.toThrow();
  });

  it("rejects a frame whose CarIdx arrays differ in length", () => {
    const frame = aligned(64);
    frame.CarIdxPosition = Array<number>(63).fill(0);

    expect(() => assertCarIdxArraysAligned(frame)).toThrow(/same length/);
  });
});
