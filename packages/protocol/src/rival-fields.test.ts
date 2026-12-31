import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { carIdxLengthMismatch } from "./car-idx.js";
import { protocolJsonSchemas } from "./json-schema.js";
import { relayRawFrameMessageSchema } from "./raw-frame.js";
import { sessionInfoMessageSchema } from "./session-info.js";
import { strategyMessageSchema } from "./strategy.js";

/** EVA-19: rival inputs on the raw frame and session info, and the rivals block. */
const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/canonical.json", import.meta.url), "utf8"),
) as {
  relayRawFrame: { payload: Record<string, unknown> };
  sessionInfo: { payload: { player: Record<string, unknown> } };
  strategy: { payload: Record<string, unknown> };
};

function validator(schema: object) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat("date-time", true);
  return ajv.compile(schema);
}

describe("raw frame CarIdxLapCompleted", () => {
  function check(fields: Record<string, unknown>): [boolean, boolean] {
    const message = structuredClone(fixture.relayRawFrame);
    Object.assign(message.payload, fields);
    return [
      relayRawFrameMessageSchema.safeParse(message).success,
      validator(protocolJsonSchemas.relayRawFrame)(message) as boolean,
    ];
  }

  it("is optional", () => {
    expect(fixture.relayRawFrame.payload).not.toHaveProperty(
      "CarIdxLapCompleted",
    );
    expect(check({})).toEqual([true, true]);
  });

  it("accepts lap counts and the -1 empty-slot sentinel", () => {
    expect(check({ CarIdxLapCompleted: [12, 11] })).toEqual([true, true]);
    expect(check({ CarIdxLapCompleted: [-1, 0] })).toEqual([true, true]);
  });

  it.each([[[1.5, 2]], [[-2, 3]], [["4", 3]], [null]])(
    "rejects %j",
    (value) => {
      expect(check({ CarIdxLapCompleted: value })).toEqual([false, false]);
    },
  );

  it("must match the other CarIdx arrays when present (ingest rule)", () => {
    // JSON Schema cannot express the length rule; Zod's refine does.
    const message = structuredClone(fixture.relayRawFrame);
    Object.assign(message.payload, { CarIdxLapCompleted: [3] });
    expect(relayRawFrameMessageSchema.safeParse(message).success).toBe(false);
    const arrays = {
      CarIdxLapDistPct: [0.1, 0.2],
      CarIdxPosition: [1, 2],
      CarIdxOnPitRoad: [false, false],
      CarIdxLastLapTime: [90, 91],
    };
    expect(carIdxLengthMismatch(arrays)).toBeNull();
    expect(
      carIdxLengthMismatch({ ...arrays, CarIdxLapCompleted: [4, 4] }),
    ).toBeNull();
    expect(
      carIdxLengthMismatch({ ...arrays, CarIdxLapCompleted: [4] }),
    ).toContain("CarIdxLapCompleted");
  });
});

describe("session info player car class", () => {
  function check(carClass: unknown): [boolean, boolean] {
    const message = structuredClone(fixture.sessionInfo);
    if (carClass !== undefined) {
      message.payload.player.carClass = carClass;
    }
    return [
      sessionInfoMessageSchema.safeParse(message).success,
      validator(protocolJsonSchemas.sessionInfo)(message) as boolean,
    ];
  }

  it("is optional, and can be blank", () => {
    expect(check(undefined)).toEqual([true, true]);
    expect(check("GT3")).toEqual([true, true]);
    expect(check("")).toEqual([true, true]);
  });

  it.each([[3], [null]])("rejects %j", (value) => {
    expect(check(value)).toEqual([false, false]);
  });
});

const pit = {
  stops: 1,
  lastStopLap: 14,
  inPitLane: false,
  lastPitLaneTimeS: 31.5,
  stintLaps: 3,
};

const standing = {
  carIdx: 4,
  carClass: "GT3",
  overallPosition: 3,
  classPosition: 2,
  lapCountSource: "sdk",
  gapToClassLeaderS: 4.2,
  intervalToCarAheadS: 4.2,
  lapsToClassLeader: 0,
  recentPaceS: 90.4,
  pit,
};

function rival(carIdx: number, extra: Record<string, unknown>) {
  return {
    ...standing,
    carIdx,
    carNumber: String(carIdx),
    label: `#${carIdx}`,
    gapToPlayerS: -1.5,
    lapsAheadOfPlayer: 0,
    lapsBehindPlayer: 0,
    gapTrend: { trend: "closing", rateSPerLap: -0.3 },
    ...extra,
  };
}

const okRivals = {
  status: "ok",
  playerClass: "GT3",
  player: standing,
  rivals: [
    rival(1, { consent: false, displayName: null }),
    rival(2, { consent: true, displayName: "Consented Driver" }),
  ],
  pitLoss: { valueS: 21.2, source: "observed", stops: 2 },
  degradation: { sPerLap: 0.08, laps: 14 },
  undercut: {
    status: "ok",
    targetCarIdx: 1,
    laps: 1,
    gainS: 2.2,
    intervalS: 1.5,
    deficitAfterS: -0.7,
    viable: true,
    smallestViableLaps: 1,
    sameLap: true,
    outLapPenaltyS: 0,
    marginS: 0.5,
    assumptions: ["equal_pit_loss", "linear_degradation"],
  },
  overcut: {
    status: "insufficient_data",
    reason: "stint_unknown",
    targetCarIdx: 1,
  },
};

describe("strategy rivals block", () => {
  function check(rivals: unknown): [boolean, boolean] {
    const message = structuredClone(fixture.strategy);
    message.payload.rivals = rivals;
    return [
      strategyMessageSchema.safeParse(message).success,
      validator(protocolJsonSchemas.strategy)(message) as boolean,
    ];
  }

  it("is optional", () => {
    expect(fixture.strategy.payload).not.toHaveProperty("rivals");
    const message = structuredClone(fixture.strategy);
    expect(strategyMessageSchema.safeParse(message).success).toBe(true);
  });

  it("accepts a full block and both insufficient-data reasons", () => {
    expect(check(okRivals)).toEqual([true, true]);
    expect(check({ ...okRivals, player: null })).toEqual([true, true]);
    for (const reason of ["no_session_info", "player_class_unknown"]) {
      expect(check({ status: "insufficient_data", reason })).toEqual([
        true,
        true,
      ]);
    }
  });

  it.each(["not_racing", "caution", "in_pits", "too_few_laps_left"])(
    "accepts a pit call withheld for %s",
    (reason) => {
      const undercut = {
        status: "insufficient_data",
        reason,
        targetCarIdx: 1,
      };
      expect(check({ ...okRivals, undercut })).toEqual([true, true]);
    },
  );

  it("rejects a name without consent", () => {
    const rivals = structuredClone(okRivals);
    rivals.rivals[0] = rival(1, { consent: false, displayName: "Hidden" });
    expect(check(rivals)).toEqual([false, false]);
  });

  it("rejects consent without a name", () => {
    const rivals = structuredClone(okRivals);
    rivals.rivals[1] = rival(2, { consent: true, displayName: null });
    expect(check(rivals)).toEqual([false, false]);
  });

  it("has no place for a member id", () => {
    const rivals = structuredClone(okRivals);
    rivals.rivals[0] = rival(1, {
      consent: false,
      displayName: null,
      memberId: 12345,
    });
    expect(check(rivals)).toEqual([false, false]);
  });

  it.each([
    [{ status: "insufficient_data", reason: "web_says_so" }],
    [{ ...okRivals, undercut: { status: "ok" } }],
    [{ ...okRivals, rivals: [rival(1, {})] }],
  ])("rejects %j", (rivals) => {
    expect(check(rivals)).toEqual([false, false]);
  });
});
