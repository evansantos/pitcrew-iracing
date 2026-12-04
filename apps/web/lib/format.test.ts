import { describe, expect, it } from "vitest";
import { formatLapTime } from "./format";

describe("formatLapTime", () => {
  it("formats minutes and seconds for the locale", () => {
    expect(formatLapTime(92.4, "en")).toBe("1:32.400");
    expect(formatLapTime(92.4, "pt-BR")).toBe("1:32,400");
  });

  it("rolls 59.9999 seconds into the next minute", () => {
    expect(formatLapTime(59.9999, "en")).toBe("1:00.000");
    expect(formatLapTime(59.9999, "pt-BR")).toBe("1:00,000");
  });

  it("formats an exact minute without a 60-second remainder", () => {
    expect(formatLapTime(60, "en")).toBe("1:00.000");
    expect(formatLapTime(120, "pt-BR")).toBe("2:00,000");
  });

  it("rejects a negative lap time", () => {
    expect(() => formatLapTime(-1, "en")).toThrow(/lap time/);
  });
});
