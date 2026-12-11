import { describe, expect, it } from "vitest";
import {
  damageLevel,
  dialFraction,
  formatClock,
  gearLabel,
  isPersonalBest,
  lapDelta,
  litShiftLights,
  SHIFT_LIGHT_COLORS,
  SHIFT_LIGHT_COUNT,
  sessionRemaining,
  shiftTone,
} from "./dashboard";

describe("dashboard rules", () => {
  it("clamps dial positions", () => {
    expect(dialFraction(150, 300)).toBe(0.5);
    expect(dialFraction(-5, 300)).toBe(0);
    expect(dialFraction(400, 300)).toBe(1);
    expect(dialFraction(Number.NaN, 300)).toBe(0);
    expect(dialFraction(10, 0)).toBe(0);
  });

  it("labels reverse, neutral and forward gears", () => {
    expect(gearLabel(-1)).toBe("R");
    expect(gearLabel(0)).toBe("N");
    expect(gearLabel(5)).toBe("5");
  });

  it("warns near redline and asks for a shift at it", () => {
    expect(shiftTone(7000, 9000)).toBe("normal");
    expect(shiftTone(7650, 9000)).toBe("near");
    expect(shiftTone(8550, 9000)).toBe("shift");
  });

  it("lights the strip from 70% of redline and fills it at redline", () => {
    expect(SHIFT_LIGHT_COLORS).toHaveLength(SHIFT_LIGHT_COUNT);
    expect(litShiftLights(6000, 9000)).toBe(0);
    expect(litShiftLights(6300, 9000)).toBe(1);
    expect(litShiftLights(7650, 9000)).toBe(6);
    expect(litShiftLights(9000, 9000)).toBe(12);
    expect(litShiftLights(9900, 9000)).toBe(12);
  });

  it("bands damage like the old dashboard", () => {
    expect(damageLevel(0.05)).toBe("ok");
    expect(damageLevel(0.1)).toBe("minor");
    expect(damageLevel(0.3)).toBe("moderate");
    expect(damageLevel(0.6)).toBe("severe");
    expect(damageLevel(0.8)).toBe("critical");
  });

  it("compares the last lap with the best", () => {
    expect(lapDelta(92.4, 91.9)).toBeCloseTo(0.5);
    expect(lapDelta(null, 91.9)).toBeNull();
    expect(isPersonalBest(91.9004, 91.9001)).toBe(true);
    expect(isPersonalBest(92.4, 91.9)).toBe(false);
    expect(isPersonalBest(92.4, null)).toBe(false);
  });

  it("counts what is left of lap-limited and timed sessions", () => {
    expect(sessionRemaining({ laps: 20, timeSeconds: null }, 3, 100)).toEqual({
      kind: "laps",
      laps: 17,
    });
    expect(
      sessionRemaining({ laps: null, timeSeconds: 1800 }, 3, 120.5),
    ).toEqual({
      kind: "time",
      seconds: 1679,
    });
    expect(sessionRemaining({ laps: null, timeSeconds: 60 }, 3, 90)).toEqual({
      kind: "time",
      seconds: 0,
    });
    expect(sessionRemaining({ laps: null, timeSeconds: null }, 3, 90)).toEqual({
      kind: "unknown",
    });
  });

  it("formats a session clock", () => {
    expect(formatClock(59)).toBe("0:59");
    expect(formatClock(1679)).toBe("27:59");
    expect(formatClock(3725)).toBe("1:02:05");
  });
});
