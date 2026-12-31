import type { StrategyPayload } from "@pitcrew/protocol";
import { describe, expect, it } from "vitest";
import {
  type Callout,
  type CalloutFacts,
  CalloutPicker,
  calloutFacts,
  type ReportEvery,
} from "./callouts";
import { initialLiveState } from "./store";
import { live } from "./test-fixtures";

type Fuel = NonNullable<CalloutFacts["fuel"]>;

function fuel(change: Partial<Fuel> = {}): Fuel {
  return {
    status: "estimated",
    litersRemaining: 30,
    litersPerLap: 2.5,
    litersToAdd: 20,
    lapsUntilEmpty: 12,
    canFinish: false,
    ...change,
  };
}

const stopIn = (lapsFromNow: number, inLap = 20) =>
  fuel({ nextStop: { inLap, lapsFromNow, addLiters: 20 } });

function gap(seconds: number, closing = true, carIdx = 5) {
  return { car: { position: 4, carNumber: "22" }, carIdx, seconds, closing };
}

const QUIET: CalloutFacts = {
  live: true,
  lap: 5,
  flags: [],
  fuel: null,
  ahead: null,
  behind: null,
};

/** Shows the picker a series of facts and says at once whatever it picks. */
function race(every: ReportEvery = null) {
  const picker = new CalloutPicker(every);
  let nowMs = 0;
  return {
    picker,
    /** Everything said for these facts, `afterS` seconds after the last. */
    at(change: Partial<CalloutFacts> = {}, afterS = 1): Callout[] {
      nowMs += afterS * 1000;
      const facts = { ...QUIET, ...change };
      picker.see(facts, nowMs);
      const said: Callout[] = [];
      for (;;) {
        const next = picker.next(facts, nowMs, "nothing");
        if (next === null) {
          return said;
        }
        said.push(next.callout);
      }
    },
  };
}

const kinds = (said: Callout[]) =>
  said.map((call) => (call.kind === "flag" ? call.flag : call.kind));

describe("CalloutPicker", () => {
  describe("flags", () => {
    it("calls each flag once, and again when it comes back later", () => {
      const { at } = race();
      at();
      expect(kinds(at({ flags: ["yellow"] }))).toEqual(["yellow"]);
      expect(at({ flags: ["yellow"] }, 40)).toEqual([]);
      at({}, 5);
      expect(at({ flags: ["yellow"] }, 5)).toEqual([]);
      at({}, 30);
      expect(kinds(at({ flags: ["yellow"] }))).toEqual(["yellow"]);
    });

    it("does not call every blue flag in traffic", () => {
      const { at } = race();
      at();
      expect(kinds(at({ flags: ["blue"] }))).toEqual(["blue"]);
      at({}, 20);
      expect(at({ flags: ["blue"] }, 20)).toEqual([]);
      at({}, 1);
      expect(kinds(at({ flags: ["blue"] }, 60))).toEqual(["blue"]);
    });

    it("says what is out when the calls start, but not an old green", () => {
      expect(kinds(race().at({ flags: ["green", "caution"] }))).toEqual([
        "caution",
      ]);
      const { at } = race();
      at();
      expect(kinds(at({ flags: ["green"] }))).toEqual(["green"]);
    });
  });

  describe("the stop", () => {
    it("is called three laps out, one lap out and on the lap", () => {
      const { at } = race();
      const said = [6, 5, 4, 3, 2, 1, 0].map((laps) =>
        kinds(at({ fuel: stopIn(laps) }, 90)),
      );
      expect(said).toEqual([[], [], [], ["stop"], [], ["stop"], ["stop"]]);
    });

    it("is not called again when the plan moves a lap and back", () => {
      const { at } = race();
      expect(at({ fuel: stopIn(3, 18) })).toEqual([
        { kind: "stop", inLap: 18, lapsFromNow: 3, addLiters: 20 },
      ]);
      for (const laps of [4, 3, 4, 3, 2, 3]) {
        expect(at({ fuel: stopIn(laps, 15 + laps) })).toEqual([]);
      }
    });

    it("starts again for the next stop", () => {
      const { at } = race();
      at({ fuel: stopIn(0) });
      at({ fuel: null }, 60);
      expect(at({ fuel: stopIn(9, 40) })).toEqual([]);
      expect(kinds(at({ fuel: stopIn(1, 40) }))).toEqual(["stop"]);
    });

    it("is not called for a car that only lacks some of its reserve", () => {
      const { at } = race();
      const short = { ...stopIn(0), reachesFlag: true };
      expect(at({ fuel: short })).toEqual([]);
    });

    it("warns when the tank won't last to the pits, once a minute", () => {
      const { at } = race();
      const dry = { ...fuel(), dryBeforeNextPit: true };
      expect(kinds(at({ fuel: dry }))).toEqual(["runs_dry"]);
      expect(at({ fuel: dry }, 30)).toEqual([]);
      expect(kinds(at({ fuel: dry }, 30))).toEqual(["runs_dry"]);
    });
  });

  describe("the cars around", () => {
    it("calls a car that closes in, once, until it has been far away", () => {
      const { at } = race();
      expect(at({ behind: gap(2) })).toEqual([]);
      expect(at({ behind: gap(1, false) })).toEqual([]);
      expect(at({ behind: gap(1.2) })).toEqual([
        { kind: "closing_behind", gap: gap(1.2) },
      ]);
      at({ behind: gap(1.8) });
      expect(at({ behind: gap(1.1) })).toEqual([]);
      expect(kinds(at({ behind: gap(1.1, true, 6) }))).toEqual([
        "closing_behind",
      ]);
      at({ behind: gap(3.5) });
      expect(kinds(at({ behind: gap(1.1) }))).toEqual(["closing_behind"]);
      expect(kinds(at({ ahead: gap(1) }))).toEqual(["closing_ahead"]);
    });

    it("waits with it while the race is neutral", () => {
      const { at } = race();
      const close = { behind: gap(1) };
      expect(kinds(at({ ...close, flags: ["caution"] }))).toEqual(["caution"]);
      expect(kinds(at(close))).toEqual(["closing_behind"]);
    });
  });

  describe("the report", () => {
    it("comes every third lap, not for the lap the calls start on", () => {
      const { at } = race(3);
      const laps = [5, 5, 6, 7, 8, 8, 9, 10, 11].map((lap) =>
        at({ lap, fuel: fuel() }).map((call) =>
          call.kind === "report" ? call.lap : call.kind,
        ),
      );
      expect(laps).toEqual([[], [], [], [], [8], [], [], [], [11]]);
    });

    it("is left out when only warnings are wanted, or nothing is known", () => {
      const quiet = race(null);
      quiet.at({ lap: 1 });
      expect(quiet.at({ lap: 9, fuel: fuel() })).toEqual([]);
      const unknown = race(1);
      unknown.at({ lap: 1 });
      expect(unknown.at({ lap: 2 })).toEqual([]);
    });

    it("counts again from the first lap of another session", () => {
      const { at } = race(3);
      at({ lap: 20, fuel: fuel() });
      expect(at({ lap: 1, fuel: fuel() })).toEqual([]);
      expect(at({ lap: 3, fuel: fuel() })).toEqual([]);
      expect(kinds(at({ lap: 4, fuel: fuel() }))).toEqual(["report"]);
    });
  });

  it("says once that the data stopped, and nothing else after", () => {
    const { at } = race(1);
    // Nothing had come yet, so nothing is lost.
    expect(at({ live: false, lap: null })).toEqual([]);
    at();
    const stale = { live: false, lap: 9, flags: ["red"] as const };
    expect(kinds(at(stale))).toEqual(["lost_data"]);
    expect(at(stale, 60)).toEqual([]);
    at();
    expect(kinds(at(stale))).toEqual(["lost_data"]);
  });

  it("drops what was waiting when the data stops", () => {
    const { picker } = race();
    picker.see({ ...QUIET, behind: gap(1) }, 0);
    const stale = { ...QUIET, behind: gap(1), live: false };
    picker.see(stale, 500);
    expect(picker.next(stale, 500, "nothing")?.callout.kind).toBe("lost_data");
    expect(picker.next(stale, 500, "nothing")).toBeNull();
  });

  it("forgets the stop and the cars of the session before", () => {
    const { at } = race();
    const facts = { fuel: stopIn(1), behind: gap(1) };
    expect(kinds(at({ lap: 20, ...facts }))).toEqual([
      "stop",
      "closing_behind",
    ]);
    at({ lap: 1, fuel: stopIn(1) });
    expect(kinds(at({ lap: 1, ...facts }))).toEqual(["stop", "closing_behind"]);
  });

  describe("while something is being spoken", () => {
    it("lets only what is urgent cut in", () => {
      const { picker } = race();
      const facts = {
        ...QUIET,
        behind: gap(1),
        flags: ["black"] as const,
      };
      picker.see(facts, 0);
      expect(picker.next(facts, 0, "urgent")).toBeNull();
      expect(picker.next(facts, 0, "ordinary")).toEqual({
        callout: { kind: "flag", flag: "black" },
        urgent: true,
      });
      expect(picker.next(facts, 0, "ordinary")).toBeNull();
      expect(picker.next(facts, 0, "nothing")?.callout.kind).toBe(
        "closing_behind",
      );
    });

    it("gives the values of the moment, and drops what no longer holds", () => {
      const { picker } = race(1);
      picker.see({ ...QUIET, behind: gap(1.4) }, 0);
      const closer = { ...QUIET, behind: gap(0.6) };
      expect(picker.next(closer, 4000, "nothing")?.callout).toEqual({
        kind: "closing_behind",
        gap: gap(0.6),
      });
      const gone = race();
      gone.picker.see({ ...QUIET, behind: gap(1) }, 0);
      expect(gone.picker.next(QUIET, 1000, "nothing")).toBeNull();
      const late = race();
      late.picker.see({ ...QUIET, behind: gap(1) }, 0);
      expect(
        late.picker.next({ ...QUIET, behind: gap(1) }, 9000, "nothing"),
      ).toBeNull();
    });
  });
});

describe("calloutFacts", () => {
  type OkRivals = Extract<
    NonNullable<StrategyPayload["rivals"]>,
    { status: "ok" }
  >;
  type Rival = OkRivals["rivals"][number];

  const standing = {
    carClass: "GT3",
    overallPosition: 9,
    lapCountSource: null,
    gapToClassLeaderS: null,
    intervalToCarAheadS: null,
    lapsToClassLeader: null,
    recentPaceS: null,
    pit: {
      stops: 0,
      lastStopLap: null,
      inPitLane: false,
      lastPitLaneTimeS: null,
      stintLaps: null,
    },
  };

  function rival(change: Partial<Rival>): Rival {
    return {
      ...standing,
      carIdx: 1,
      classPosition: 1,
      carNumber: "11",
      label: "#11",
      gapToPlayerS: null,
      lapsAheadOfPlayer: null,
      lapsBehindPlayer: null,
      gapTrend: { trend: "closing", rateSPerLap: -0.2 },
      consent: true,
      displayName: "Named Driver",
      ...change,
    } as Rival;
  }

  function stateWith(rivals: Rival[]) {
    const { payload } = live("strategy.recommendation", 0);
    const none = {
      status: "insufficient_data",
      reason: "no_pace",
      targetCarIdx: null,
    } as const;
    return {
      ...initialLiveState(null),
      strategy: {
        ...payload,
        rivals: {
          status: "ok",
          playerClass: "GT3",
          player: { ...standing, carIdx: 0, classPosition: 3 },
          rivals,
          pitLoss: null,
          degradation: null,
          undercut: none,
          overcut: none,
        } satisfies OkRivals,
      },
    };
  }

  it("takes the next cars of the player's class, and never a name", () => {
    const facts = calloutFacts(
      stateWith([
        rival({
          classPosition: 2,
          gapToPlayerS: 0.2,
          carIdx: 7,
          carClass: "GTP",
        }),
        rival({ classPosition: 1, gapToPlayerS: 9 }),
        rival({ classPosition: 2, gapToPlayerS: 1.5, carIdx: 2 }),
        rival({ classPosition: 4, gapToPlayerS: -0.8, carIdx: 4 }),
      ]),
      true,
    );
    expect(facts.ahead).toMatchObject({ carIdx: 2, seconds: 1.5 });
    expect(facts.behind).toMatchObject({ carIdx: 4, seconds: 0.8 });
    expect(JSON.stringify(facts)).not.toContain("Named");
  });

  it("gives no gap when the order and the timing disagree", () => {
    const facts = calloutFacts(
      stateWith([
        rival({ classPosition: 2, gapToPlayerS: -0.1 }),
        rival({ classPosition: 4, gapToPlayerS: null }),
      ]),
      true,
    );
    expect([facts.ahead, facts.behind]).toEqual([null, null]);
  });

  it("calls a full course caution once, without its yellow", () => {
    const snapshot = live("domain.snapshot", 0).payload;
    const facts = calloutFacts(
      {
        ...initialLiveState(null),
        snapshot: { ...snapshot, flags: ["yellow", "caution", "white"] },
      },
      true,
    );
    expect(facts.flags).toEqual(["caution", "white"]);
  });
});
