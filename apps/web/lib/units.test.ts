import { describe, expect, it } from "vitest";
import {
  displayFuel,
  displayPressure,
  displaySpeed,
  displayTemperature,
  roundedFuel,
  roundedLapsOfFuel,
} from "./units";

describe("display units", () => {
  it("keeps metric display in liters, km/h, celsius, and kPa", () => {
    expect(displayFuel(3.785411784, "metric")).toEqual({
      value: 3.785411784,
      unit: "L",
    });
    expect(displaySpeed(10, "metric").unit).toBe("km/h");
    expect(displaySpeed(10, "metric").value).toBeCloseTo(36);
    expect(displayTemperature(0, "metric")).toEqual({ value: 0, unit: "°C" });
    expect(displayPressure(100, "metric")).toEqual({ value: 100, unit: "kPa" });
  });

  it("never shows less fuel than needed or more laps than it lasts", () => {
    for (let i = 0; i <= 5000; i += 1) {
      const needed = i * 0.0237;
      const metric = roundedFuel(needed, "metric", "up").value;
      const liters = roundedFuel(needed, "imperial", "up").value * 3.785411784;
      // Up to one more digit: 0.1 L, and 0.01 gal is 0.0379 L.
      expect(metric).toBeGreaterThan(needed - 1e-6);
      expect(metric).toBeLessThan(needed + 0.1 + 1e-6);
      expect(liters).toBeGreaterThan(needed - 1e-6);
      expect(liters).toBeLessThan(needed + 0.0379 + 1e-6);
      expect(roundedLapsOfFuel(needed)).toBeLessThan(needed + 1e-6);
      expect(roundedLapsOfFuel(needed)).toBeGreaterThan(needed - 0.1 - 1e-6);
    }
  });

  it("never shows more fuel than there will be when rounding down", () => {
    expect(roundedFuel(1.29, "metric", "down").value).toBe(1.2);
    // 0.3 L * 10 is a hair under 3 in floats.
    expect(roundedFuel(0.1 + 0.2, "metric", "down").value).toBe(0.3);
    expect(roundedFuel(0.29999999999999993, "metric", "down").value).toBe(0.3);
    // 1.25 L is 0.3302 gal.
    expect(roundedFuel(1.25, "imperial", "down").value).toBe(0.33);
  });

  it("converts imperial only at display", () => {
    expect(displayFuel(3.785411784, "imperial").unit).toBe("gal");
    expect(displayFuel(3.785411784, "imperial").value).toBeCloseTo(1);
    expect(displaySpeed(10, "imperial").unit).toBe("mph");
    expect(displaySpeed(10, "imperial").value).toBeCloseTo(22.369362920544);
    expect(displayTemperature(0, "imperial").value).toBeCloseTo(32);
    expect(displayTemperature(100, "imperial").value).toBeCloseTo(212);
    expect(displayPressure(100, "imperial").unit).toBe("psi");
    expect(displayPressure(100, "imperial").value).toBeCloseTo(14.503773773);
  });
});
