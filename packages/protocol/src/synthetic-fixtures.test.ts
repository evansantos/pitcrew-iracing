import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { relayRawFrameMessageSchema } from "./raw-frame.js";

const NOT_LAP_LIMITED = 32767;

interface SyntheticFile {
  synthetic: boolean;
  note: string;
  message: {
    payload: {
      SessionLapsRemainEx: number;
      SessionTimeRemain: number;
      PlayerCarPosition: number;
      CarIdxLapDistPct: number[];
      CarIdxPosition: number[];
    };
  };
}

function load(name: string): SyntheticFile {
  return JSON.parse(
    readFileSync(
      new URL(`../fixtures/synthetic/${name}`, import.meta.url),
      "utf8",
    ),
  ) as SyntheticFile;
}

describe("synthetic 64-slot stand-ins", () => {
  it("parses a lap-limited race frame with empty slots", () => {
    const file = load("SYNTHETIC-race-lap-limited-64.json");
    expect(file.synthetic).toBe(true);
    expect(file.note.toLowerCase()).toContain("synthetic");
    expect(relayRawFrameMessageSchema.safeParse(file.message).success).toBe(
      true,
    );
    expect(file.message.payload.CarIdxLapDistPct).toHaveLength(64);
    expect(file.message.payload.CarIdxLapDistPct).toContain(-1);
    expect(file.message.payload.SessionLapsRemainEx).not.toBe(NOT_LAP_LIMITED);
    expect(
      file.message.payload.CarIdxLapDistPct.filter(
        (distance) => distance === -1,
      ).length,
    ).toBeGreaterThan(0);
    expect(file.message.payload.CarIdxPosition).toContain(0);
  });

  it("parses a timed session whose lap sentinel stays out of the snapshot", () => {
    const file = load("SYNTHETIC-timed-session-64.json");
    expect(file.synthetic).toBe(true);
    expect(relayRawFrameMessageSchema.safeParse(file.message).success).toBe(
      true,
    );
    expect(file.message.payload.SessionLapsRemainEx).toBe(NOT_LAP_LIMITED);
    expect(file.message.payload.SessionTimeRemain).toBeGreaterThan(0);
    expect(file.message.payload.PlayerCarPosition).toBe(0);
    expect(JSON.stringify(file)).not.toMatch(/UserID|CustID|memberId/i);
  });
});
