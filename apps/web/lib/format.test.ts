import { describe, expect, it } from "vitest";
import { formatLapTime } from "./format";

describe("formatLapTime", () => {
  it("formats minutes and seconds for the locale", () => {
    expect(formatLapTime(92.4, "en")).toBe("1:32.400");
    expect(formatLapTime(92.4, "pt-BR")).toBe("1:32,400");
  });

  it("rejects a negative lap time", () => {
    expect(() => formatLapTime(-1, "en")).toThrow(/lap time/);
  });
});
