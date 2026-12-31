import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  domainSnapshot,
  nextSnapshotTires,
  type SnapshotFrame,
  type SnapshotSessionInfo,
  shownFlags,
  snapshotRoster,
} from "./snapshot.js";

const canonical = JSON.parse(
  readFileSync(
    new URL("../../protocol/fixtures/canonical.json", import.meta.url),
    "utf8",
  ),
) as {
  relayRawFrame: { payload: SnapshotFrame };
  sessionInfo: { payload: SnapshotSessionInfo };
};

const INFO = canonical.sessionInfo.payload;

function frame(overrides: Partial<SnapshotFrame> = {}): SnapshotFrame {
  return { ...canonical.relayRawFrame.payload, ...overrides };
}

function snapshot(
  overrides: Partial<SnapshotFrame> = {},
  info: SnapshotSessionInfo = INFO,
) {
  const raw = frame(overrides);
  return domainSnapshot(
    raw,
    snapshotRoster(info),
    nextSnapshotTires(null, raw),
  );
}

describe("domainSnapshot", () => {
  it("maps the canonical frame, field by field", () => {
    const { tires, ...rest } = snapshot();
    expect(rest).toEqual({
      sessionTimeSeconds: 120.5,
      lap: 3,
      lapDistPct: 0.42,
      session: { timeRemainSeconds: 1800, lapsRemaining: 12 },
      flags: [],
      onPitRoad: false,
      player: {
        speedMps: 62.4,
        rpm: 6400,
        gear: 4,
        throttle: 0.8,
        brake: 0,
        fuelLiters: 41.2,
        fuelPct: 0.55,
        lastLapSeconds: 92.4,
        bestLapSeconds: 91.1,
        position: 4,
        classPosition: 2,
        incidentCount: 0,
        displayName: "PitCrew Dev",
      },
      track: { tempCelsius: 32.5, airTempCelsius: 22.1 },
      // Slot 0 is the player.
      opponents: [
        {
          carIdx: 1,
          carNumber: "12",
          position: 5,
          lapDistPct: 0.4,
          consent: false,
          displayName: null,
        },
      ],
      damage: null,
    });
    // LF 78 + 82 + 80 = 240, RF 243, LR 233, RR 236, each over three.
    // Wear is 0.98, 0.97, 0.96 in front and 0.99, 0.98, 0.97 at the rear.
    expect(tires.lf.tempCelsius).toBeCloseTo(80, 9);
    expect(tires.rf.tempCelsius).toBeCloseTo(81, 9);
    expect(tires.lr.tempCelsius).toBeCloseTo(77.6667, 4);
    expect(tires.rr.tempCelsius).toBeCloseTo(78.6667, 4);
    expect(tires.lf.wearRemaining).toBeCloseTo(0.97, 9);
    expect(tires.rf.wearRemaining).toBeCloseTo(0.97, 9);
    expect(tires.lr.wearRemaining).toBeCloseTo(0.98, 9);
    expect(tires.rr.wearRemaining).toBeCloseTo(0.98, 9);
  });

  it("turns the SDK's not-yet values into null", () => {
    const early = snapshot({
      PlayerCarPosition: 0,
      PlayerCarClassPosition: 0,
      LapLastLapTime: -1,
      LapBestLapTime: 0,
      CarIdxPosition: [0, 0],
    });
    expect(early.player).toMatchObject({
      position: null,
      classPosition: null,
      lastLapSeconds: null,
      bestLapSeconds: null,
    });
    expect(early.opponents[0]?.position).toBeNull();
  });

  it("gives the sim's own time and laps left, and null where it has none", () => {
    const left = (SessionTimeRemain: number, SessionLapsRemainEx: number) => {
      const { session } = snapshot({ SessionTimeRemain, SessionLapsRemainEx });
      return [session.timeRemainSeconds, session.lapsRemaining];
    };
    expect(left(180.5, 17)).toEqual([180.5, 17]);
    expect(left(0, 0)).toEqual([0, 0]);
    // Clock not started, and no lap limit.
    expect(left(-1, 32767)).toEqual([null, null]);
    expect(left(60, -1)).toEqual([60, null]);
    // 48 hours and up is no time limit: iRacing's 604800 s counts down.
    expect(left(172799, 5)).toEqual([172799, 5]);
    expect(left(172800, 5)).toEqual([null, 5]);
    expect(left(604700, 5)).toEqual([null, 5]);
  });

  it("lists only occupied slots that session info names, and never the player", () => {
    const info: SnapshotSessionInfo = {
      player: { carIdx: 3, displayName: "Me" },
      drivers: [
        { carIdx: 1, carNumber: "", consent: false, displayName: null },
        { carIdx: 2, carNumber: "  ", consent: true, displayName: "Named" },
        // Some relays may list the player too.
        { carIdx: 3, carNumber: "7", consent: true, displayName: "Me" },
        { carIdx: 4, carNumber: "44", consent: false, displayName: null },
        // -0.5 is on the wire's range but is no place on track.
        { carIdx: 5, carNumber: "55", consent: false, displayName: null },
      ],
    };
    // Slot 0 is on track but not in session info, as a pace car would be.
    const { opponents } = snapshot(
      {
        CarIdxLapDistPct: [0.9, 0, 0.2, 0.3, -1, -0.5],
        CarIdxPosition: [0, 1, 2, 3, 4, 5],
      },
      info,
    );
    expect(opponents).toEqual([
      {
        carIdx: 1,
        carNumber: "-",
        position: 1,
        lapDistPct: 0,
        consent: false,
        displayName: null,
      },
      {
        carIdx: 2,
        carNumber: "-",
        position: 2,
        lapDistPct: 0.2,
        consent: true,
        displayName: "Named",
      },
    ]);
  });

  it("drops a name that came without consent", () => {
    const roster = snapshotRoster({
      player: INFO.player,
      drivers: [
        { carIdx: 1, carNumber: "12", consent: false, displayName: "Leaked" },
      ],
    });
    expect(roster.cars.get(1)).toEqual({
      carNumber: "12",
      consent: false,
      displayName: null,
    });
  });
});

describe("domainSnapshot on pit road", () => {
  it.each([
    [{}, false],
    [{ OnPitRoad: true }, true],
    // A relay that does not send OnPitRoad still knows the stall.
    [{ PlayerCarInPitStall: true }, true],
  ])("%j: %s", (change, expected) => {
    const raw = frame(change);
    const roster = snapshotRoster(INFO);
    const tires = nextSnapshotTires(null, raw);
    expect(domainSnapshot(raw, roster, tires).onPitRoad).toBe(expected);
  });
});

describe("shownFlags", () => {
  it.each([
    [0, []],
    [0x0001, ["checkered"]],
    [0x0002 | 0x0020, ["blue", "white"]],
    // A steady and a waved yellow are one flag to a driver.
    [0x0008 | 0x0100, ["yellow"]],
    [0x8000 | 0x0200, ["caution", "oneLapToGreen"]],
    [0x0011_0000, ["black", "repair"]],
    // Debris, start lights and the bit that makes the number negative.
    [0x0040 | 0x2000_0000 | -0x8000_0000, []],
  ])("reads %i as %j", (bits, flags) => {
    expect(shownFlags(bits)).toEqual(flags);
  });
});

describe("nextSnapshotTires", () => {
  it("keeps the stall wear and its lap while temperatures move", () => {
    const wear = (value: number) => ({
      LFwearL: value,
      LFwearM: value,
      LFwearR: value,
    });
    const temp = (value: number) => ({
      LFtempCL: value,
      LFtempCM: value,
      LFtempCR: value,
    });
    const joined = nextSnapshotTires(
      null,
      frame({ ...wear(0.75), ...temp(90), Lap: 8 }),
    );
    expect(joined.lf).toEqual({
      wearRemaining: 0.75,
      tempCelsius: 90,
      measuredOnLap: null,
    });
    const stall = nextSnapshotTires(
      joined,
      frame({ ...wear(0.5), ...temp(60), Lap: 9, PlayerCarInPitStall: true }),
    );
    const later = nextSnapshotTires(
      stall,
      frame({ ...wear(0.25), ...temp(95), Lap: 12 }),
    );
    expect(later.lf).toEqual({
      wearRemaining: 0.5,
      tempCelsius: 95,
      measuredOnLap: 9,
    });
  });
});
