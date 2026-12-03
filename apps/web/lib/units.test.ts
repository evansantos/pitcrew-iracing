import { describe, expect, it } from "vitest";
import {
  displayFuel,
  displayPressure,
  displaySpeed,
  displayTemperature,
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
