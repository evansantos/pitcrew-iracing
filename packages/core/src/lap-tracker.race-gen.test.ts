import { describe, expect, it } from "vitest";
import { generateRace } from "./lap-tracker.race-gen.js";

describe("lap tracker race generator", () => {
  it("emits aligned frames and truth with valid player samples", () => {
    const race = generateRace({
      lapLimited: true,
      raceLaps: 3,
      timedSeconds: 20,
      playerLapS: 10,
      leaderLapS: 9,
      otherLapS: 11,
      hz: 10,
      carCount: 2,
      caution: true,
      localYellow: true,
      pit: true,
      pitWithTow: true,
      tow: false,
      droppedFrames: true,
      dt0: true,
      sessionChange: true,
      checkered: true,
      flagDrop: true,
      inheritP1AfterReturn: false,
      inheritP1OnReturn: false,
      leaderSlotMinusOne: true,
    });
    expect(race.frames.length).toBe(race.truth.length);
    expect(race.frames.length).toBeGreaterThan(20);
    for (const frame of race.frames) {
      expect(Number.isFinite(frame.SessionTime)).toBe(true);
      expect(frame.LapDistPct).toBeGreaterThanOrEqual(0);
      expect(frame.LapDistPct).toBeLessThanOrEqual(1);
      expect(frame.FuelLevel).toBeGreaterThanOrEqual(0);
    }
  });
});
