import { describe, expect, it } from "vitest";
import {
  classFilterOptions,
  formatGapSeconds,
  formatIntervalSeconds,
  opponentRows,
  pitLabel,
} from "./opponents";

const pit = {
  stops: 1,
  lastStopLap: 4,
  inPitLane: false,
  lastPitLaneTimeS: 28.5,
  stintLaps: 3,
};

const standing = {
  carClass: "GT3",
  overallPosition: 2,
  classPosition: 2,
  lapCountSource: "sdk" as const,
  gapToClassLeaderS: 1.2,
  intervalToCarAheadS: 1.2,
  lapsToClassLeader: 0,
  recentPaceS: 91.2,
  pit,
};

describe("formatGapSeconds", () => {
  it("signs a gap as ahead or behind the player", () => {
    expect(formatGapSeconds(1.24, "en")).toBe("+1.2s");
    expect(formatGapSeconds(-0.8, "en")).toBe("-0.8s");
    expect(formatGapSeconds(0, "en")).toBe("0.0s");
    expect(formatGapSeconds(null, "en")).toBe("—");
  });

  it("uses minutes once the gap is a minute or more", () => {
    expect(formatGapSeconds(75.4, "en")).toBe("+1:15.4");
  });
});

describe("formatIntervalSeconds", () => {
  it("shows the interval to the car ahead, or a dash for the leader", () => {
    expect(formatIntervalSeconds(2.05, "en")).toBe("2.1s");
    expect(formatIntervalSeconds(null, "en")).toBe("—");
  });
});

describe("pitLabel", () => {
  it("says when a car is in the pit lane, otherwise the stop count", () => {
    expect(pitLabel({ ...pit, inPitLane: true }, "Pit")).toBe("Pit");
    expect(pitLabel(pit, "Pit")).toBe("1");
  });
});

describe("opponentRows", () => {
  const player = {
    ...standing,
    carIdx: 0,
    overallPosition: 2,
    classPosition: 1,
    gapToClassLeaderS: 1.2,
    intervalToCarAheadS: 1.2,
  };
  const hidden = {
    ...standing,
    carIdx: 1,
    carNumber: "12",
    label: "#12",
    overallPosition: 1,
    classPosition: 1,
    gapToPlayerS: 1.2,
    lapsAheadOfPlayer: 0,
    lapsBehindPlayer: 0,
    gapTrend: { trend: "stable" as const, rateSPerLap: 0 },
    consent: false as const,
    displayName: null,
  };
  const named = {
    ...standing,
    carIdx: 2,
    carClass: "GT4",
    carNumber: "3",
    label: "#3",
    overallPosition: 3,
    classPosition: 1,
    gapToPlayerS: -2.4,
    lapsAheadOfPlayer: 0,
    lapsBehindPlayer: 0,
    gapTrend: { trend: "opening" as const, rateSPerLap: 0.2 },
    consent: true as const,
    displayName: "Consented Driver",
  };

  it("puts the player in the list with their own name", () => {
    const rows = opponentRows({
      player,
      rivals: [hidden, named],
      playerCarNumber: "7",
      playerName: "PitCrew Dev",
      playerLastLapS: 92.4,
      playerBestLapS: 91.1,
      anonymous: (carIdx) => `Driver ${carIdx}`,
    });
    expect(rows.map((row) => row.carIdx)).toEqual([1, 0, 2]);
    expect(rows.find((row) => row.isPlayer)?.label).toBe("PitCrew Dev");
    expect(rows.find((row) => row.isPlayer)?.lastLapS).toBe(92.4);
    expect(rows.find((row) => row.isPlayer)?.bestLapS).toBe(91.1);
  });

  it("anonymizes other drivers unless they consented", () => {
    const rows = opponentRows({
      player,
      rivals: [hidden, named],
      playerCarNumber: "7",
      playerName: "PitCrew Dev",
      playerLastLapS: null,
      playerBestLapS: null,
      anonymous: (carIdx) => `Driver ${carIdx}`,
    });
    expect(rows.find((row) => row.carIdx === 1)?.label).toBe("P1 #12");
    expect(rows.find((row) => row.carIdx === 2)?.label).toBe(
      "Consented Driver",
    );
    expect(JSON.stringify(rows)).not.toMatch(/member/i);
  });

  it("always anonymizes when a consent signal is missing", () => {
    const unsigned = {
      ...hidden,
      consent: undefined,
      displayName: "Secret Name",
    };
    const rows = opponentRows({
      player,
      rivals: [unsigned as unknown as typeof hidden],
      playerCarNumber: "7",
      playerName: "PitCrew Dev",
      playerLastLapS: null,
      playerBestLapS: null,
      anonymous: (carIdx) => `Driver ${carIdx}`,
    });
    expect(rows.find((row) => row.carIdx === 1)?.label).toBe("P1 #12");
    expect(rows.some((row) => row.label === "Secret Name")).toBe(false);
  });
});

describe("classFilterOptions", () => {
  it("lists All plus each class in the field", () => {
    expect(
      classFilterOptions([
        { carClass: "GT3" },
        { carClass: "GT4" },
        { carClass: "GT3" },
      ]),
    ).toEqual(["all", "GT3", "GT4"]);
  });
});
