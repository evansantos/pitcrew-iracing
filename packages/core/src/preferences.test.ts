import { describe, expect, it } from "vitest";
import { engineerLanguage, isUnitSystem } from "./preferences.js";

describe("user preferences", () => {
  it("gives the AI engineer the user's language", () => {
    expect(engineerLanguage({ locale: "pt-BR", units: "metric" })).toBe(
      "pt-BR",
    );
    expect(engineerLanguage({ locale: "en", units: "imperial" })).toBe("en");
  });

  it("recognizes the two unit systems", () => {
    expect(isUnitSystem("metric")).toBe(true);
    expect(isUnitSystem("imperial")).toBe(true);
    expect(isUnitSystem("SI")).toBe(false);
  });
});
