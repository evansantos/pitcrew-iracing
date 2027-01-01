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
    lapsUntilEmpty: 12,
    canFinish: false,
    rough: false,
    followsLeader: false,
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
  hasStrategy: true,
  lap: 5,
  lapDistPct: 0.1,
  onPitRoad: false,
  leading: false,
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
    /**
     * Everything said for these facts, `afterS` seconds after the last. They
     * hold for three seconds, so that nothing is left waiting to be sure.
     */
    at(change: Partial<CalloutFacts> = {}, afterS = 1): Callout[] {
      nowMs += afterS * 1000;
      const facts = { ...QUIET, ...change };
      const said: Callout[] = [];
      for (let i = 0; i <= 3; i += 1) {
        picker.see(facts, nowMs + i * 1000);
        for (;;) {
          const next = picker.next(facts, nowMs + i * 1000, "nothing");
          if (next === null) {
            break;
          }
          said.push(next.callout);
        }
      }
      nowMs += 3000;
      return said;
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
      expect(kinds(at({ flags: ["blue"] }, 70))).toEqual(["blue"]);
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
        {
          kind: "stop",
          inLap: 18,
          lapsFromNow: 3,
          addLiters: 20,
          tight: false,
          rough: false,
        },
      ]);
      for (const laps of [4, 3, 4, 3, 2, 3]) {
        expect(at({ fuel: stopIn(laps, 15 + laps) })).toEqual([]);
      }
    });

    it("starts again for the next stop", () => {
      const { at } = race();
      at({ fuel: stopIn(0) });
      at({ fuel: stopIn(0), onPitRoad: true }, 60);
      expect(at({ fuel: stopIn(9, 40) })).toEqual([]);
      expect(kinds(at({ fuel: stopIn(1, 40) }))).toEqual(["stop"]);
    });

    it("is not called for a car that only lacks some of its reserve", () => {
      const { at } = race();
      const short = { ...stopIn(0), reachesFlag: true };
      expect(at({ fuel: short })).toEqual([]);
    });

    it("is called again on the next lap for a car that stayed out", () => {
      const { at } = race();
      expect(kinds(at({ lap: 14, fuel: stopIn(0, 14) }))).toEqual(["stop"]);
      // The plan finds one more lap, and takes it back.
      at({ lap: 14, fuel: stopIn(1, 15) });
      expect(at({ lap: 14, fuel: stopIn(0, 14) })).toEqual([]);
      expect(at({ lap: 15, fuel: stopIn(0, 15) })).toEqual([
        {
          kind: "stop",
          inLap: 15,
          lapsFromNow: 0,
          addLiters: 20,
          tight: false,
          rough: false,
        },
      ]);
      expect(at({ lap: 15, fuel: stopIn(0, 15) }, 30)).toEqual([]);
    });

    it("is not repeated when the plan does without it for a moment", () => {
      const { at } = race();
      expect(kinds(at({ fuel: stopIn(1) }))).toEqual(["stop"]);
      const reaches = fuel({ canFinish: true, nextStop: null });
      for (let i = 0; i < 4; i += 1) {
        expect(at({ fuel: reaches }, 5)).toEqual([]);
        expect(at({ fuel: stopIn(1) }, 5)).toEqual([]);
      }
    });

    it("is taken back once, when the plan keeps doing without it", () => {
      const { at } = race();
      at({ fuel: stopIn(1) });
      const reaches = fuel({ canFinish: true, nextStop: null });
      expect(at({ fuel: reaches })).toEqual([]);
      expect(kinds(at({ fuel: reaches }, 20))).toEqual(["stop_off"]);
      expect(at({ fuel: reaches }, 60)).toEqual([]);
      // A stop nobody was told about needs no taking back.
      const other = race();
      other.at({ fuel: stopIn(8) });
      other.at({ fuel: reaches });
      expect(other.at({ fuel: reaches }, 60)).toEqual([]);
    });

    it("is not called when it is too late in the lap to turn in", () => {
      const { at } = race();
      expect(at({ fuel: stopIn(0), lapDistPct: 0.95 })).toEqual([]);
      expect(kinds(at({ fuel: stopIn(1), lapDistPct: 0.95 }))).toEqual([
        "stop",
      ]);
    });

    it("and a dry tank are not called on pit road, where the car already is", () => {
      const { at } = race();
      const dry = { ...stopIn(0), dryBeforeNextPit: true };
      expect(at({ fuel: dry, onPitRoad: true })).toEqual([]);
      expect(at({ fuel: stopIn(0), onPitRoad: true })).toEqual([]);
    });

    it("is not called on what the plan says only for a moment", () => {
      const { picker } = race();
      const dry = { ...QUIET, fuel: fuel({ dryBeforeNextPit: true }) };
      for (const [facts, atMs] of [
        [{ ...QUIET, fuel: stopIn(0) }, 0],
        [QUIET, 1500],
        [{ ...QUIET, fuel: stopIn(0) }, 1600],
        [dry, 3000],
        [QUIET, 4900],
        [dry, 5000],
        [QUIET, 7100],
      ] as const) {
        picker.see(facts, atMs);
        expect(picker.next(facts, atMs, "nothing")).toBeNull();
      }
    });

    it("comes with a warning when the car may just reach the pits", () => {
      const { at } = race();
      const close = {
        ...stopIn(0, 9),
        dryBeforeNextPit: true,
        mayReachPits: true,
      };
      expect(at({ fuel: close })).toEqual([
        {
          kind: "stop",
          inLap: 9,
          lapsFromNow: 0,
          addLiters: 20,
          tight: true,
          rough: false,
        },
      ]);
    });

    it("is not taken back while there is nothing to spare", () => {
      const { at } = race();
      at({ fuel: stopIn(1) });
      const barely = fuel({ reachesFlag: true });
      at({ fuel: barely });
      expect(at({ fuel: barely }, 60)).toEqual([]);
    });

    it("is spoken again after a flag cut it off", () => {
      const { picker } = race();
      const facts = { ...QUIET, fuel: stopIn(3) };
      picker.see(facts, 0);
      picker.see(facts, 2500);
      expect(picker.next(facts, 2500, "nothing")?.callout.kind).toBe("stop");
      const yellow = { ...facts, flags: ["yellow"] as const };
      picker.see(yellow, 3500);
      expect(picker.next(yellow, 3500, "ordinary")?.callout.kind).toBe("flag");
      expect(picker.next(yellow, 5000, "nothing")?.callout.kind).toBe("stop");
      expect(picker.next(yellow, 9000, "nothing")).toBeNull();
    });

    it("turns into a warning to save fuel once it is too late to turn in", () => {
      // The pits are close, but nobody knows where this track's entry is.
      for (const [lapDistPct, lapsUntilEmpty] of [
        [0.9, 0.08],
        [0.91, 0.07],
        [0.86, 0.13],
      ] as const) {
        const { at } = race();
        const late = {
          ...stopIn(0, 9),
          lapsUntilEmpty,
          dryBeforeNextPit: true,
          mayReachPits: true,
        };
        expect(kinds(at({ lap: 9, fuel: late, lapDistPct }))).toEqual([
          "runs_dry",
        ]);
      }
    });

    it("warns without another wait when the moment to call it passes", () => {
      const { picker } = race();
      const fuelNow = {
        ...stopIn(0, 9),
        dryBeforeNextPit: true,
        mayReachPits: true,
      };
      const early = { ...QUIET, lap: 9, fuel: fuelNow, lapDistPct: 0.84 };
      picker.see(early, 0);
      expect(picker.next(early, 0, "nothing")).toBeNull();
      const late = { ...early, lapDistPct: 0.87 };
      picker.see(late, 2100);
      expect(picker.next(late, 2100, "nothing")?.callout.kind).toBe("runs_dry");
    });

    it("is enough: a driver told to come in hears no second warning", () => {
      const { at } = race();
      const close = {
        ...stopIn(0, 9),
        dryBeforeNextPit: true,
        mayReachPits: true,
      };
      expect(kinds(at({ lap: 9, fuel: close, lapDistPct: 0.5 }))).toEqual([
        "stop",
      ]);
      expect(at({ lap: 9, fuel: close, lapDistPct: 0.9 })).toEqual([]);
      // But it is news again a lap later.
      const dry = fuel({ dryBeforeNextPit: true });
      expect(kinds(at({ lap: 10, fuel: dry, lapDistPct: 0.1 }))).toEqual([
        "runs_dry",
      ]);
    });

    it("gives way to the warning when the car can't get there", () => {
      const { at } = race();
      const dry = { ...stopIn(0), dryBeforeNextPit: true };
      expect(kinds(at({ fuel: dry }))).toEqual(["runs_dry"]);
    });

    it("warns when the tank won't last to the pits, once a minute", () => {
      const { at } = race();
      const dry = { ...fuel(), dryBeforeNextPit: true };
      expect(kinds(at({ fuel: dry }))).toEqual(["runs_dry"]);
      expect(at({ fuel: dry }, 30)).toEqual([]);
      expect(kinds(at({ fuel: dry }, 40))).toEqual(["runs_dry"]);
      // Nothing left to save.
      const empty = { ...dry, lapsUntilEmpty: 0 };
      expect(at({ fuel: empty }, 90)).toEqual([]);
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

  it("speaks the stop before the report, however long it had to wait", () => {
    const { picker } = race(1);
    const before = { ...QUIET, lap: 5, fuel: stopIn(4) };
    picker.see(before, 0);
    picker.see(before, 5000);
    // The new lap's snapshot comes first, then its strategy.
    picker.see({ ...before, lap: 6 }, 6000);
    expect(picker.next({ ...before, lap: 6 }, 6000, "nothing")).toBeNull();
    const facts = { ...QUIET, lap: 6, fuel: stopIn(3) };
    picker.see(facts, 6050);
    expect(picker.next(facts, 6050, "nothing")?.callout.kind).toBe("stop");
    expect(picker.next(facts, 9000, "nothing")?.callout.kind).toBe("report");

    const late = race();
    late.picker.see(facts, 0);
    late.picker.see(facts, 2000);
    expect(late.picker.next(facts, 30_000, "nothing")?.callout.kind).toBe(
      "stop",
    );
  });

  it("speaks a stop before a report that has waited longer", () => {
    const { picker } = race(1);
    const before = { ...QUIET, lap: 5, fuel: stopIn(4) };
    picker.see(before, 0);
    picker.see({ ...before, lap: 6 }, 3000);
    const facts = { ...QUIET, lap: 6, fuel: stopIn(3) };
    // Something else was being spoken all the while.
    picker.see(facts, 5000);
    expect(picker.next(facts, 7000, "nothing")?.callout.kind).toBe("stop");
  });

  it("does not speak a stop that waited until the car was on pit road", () => {
    const { picker } = race();
    picker.see({ ...QUIET, fuel: stopIn(1) }, 0);
    picker.see({ ...QUIET, fuel: stopIn(1) }, 2500);
    const pitting = { ...QUIET, fuel: stopIn(1), onPitRoad: true };
    expect(picker.next(pitting, 3000, "nothing")).toBeNull();
  });

  it("goes quiet once the player has taken the checkered flag", () => {
    const { at } = race(1);
    at({ lap: 19, fuel: fuel() });
    const flags = ["checkered"] as const;
    expect(kinds(at({ lap: 19, fuel: fuel(), flags }))).toEqual(["checkered"]);
    // Behind the leader, there is still a lap to finish.
    expect(kinds(at({ lap: 19, fuel: stopIn(0), flags }))).toEqual(["stop"]);
    const after = { fuel: stopIn(0, 21), flags, behind: gap(1) };
    expect(at({ lap: 20, ...after })).toEqual([]);
    expect(at({ lap: 21, ...after }, 60)).toEqual([]);
    at({ lap: 1, fuel: fuel() });
    expect(kinds(at({ lap: 2, fuel: fuel() }))).toEqual(["report"]);
  });

  it("tries a failed red flag again, even past the finish, but only once", () => {
    const { picker } = race();
    const flagged = { ...QUIET, lap: 19, flags: ["checkered", "red"] as const };
    picker.see({ ...flagged, flags: [] }, 0);
    picker.see(flagged, 1000);
    const red = { callout: { kind: "flag", flag: "red" }, urgent: true };
    expect(picker.next(flagged, 1000, "nothing")).toEqual(red);
    const over = { ...flagged, lap: 20 };
    picker.see(over, 2000);
    expect(picker.unheard()).toBe(true);
    expect(picker.next(over, 2000, "nothing")).toEqual(red);
    expect(picker.unheard()).toBe(false);
    expect(picker.next(over, 2000, "nothing")?.callout).toEqual({
      kind: "flag",
      flag: "checkered",
    });
    // An ordinary call is not worth another try.
    expect(picker.unheard()).toBe(false);
    expect(picker.next(over, 2000, "nothing")).toBeNull();
  });

  it("drops what was waiting when the player finishes", () => {
    const { picker } = race();
    const flags = ["checkered"] as const;
    const close = { ...QUIET, lap: 19, flags, behind: gap(1) };
    picker.see(close, 0);
    const over = { ...close, lap: 20 };
    picker.see(over, 1000);
    expect(picker.next(over, 1000, "nothing")?.callout.kind).toBe("flag");
    expect(picker.next(over, 1000, "nothing")).toBeNull();
  });

  describe("on a last lap without the reserve", () => {
    const short = fuel({
      lapsUntilEmpty: 0.9,
      canFinish: true,
      lastLapShortOfReserve: true,
    });

    it("says once to save fuel, and not again in the report", () => {
      const { at } = race(1);
      at({ lap: 19 });
      expect(at({ lap: 20, fuel: short })).toEqual([
        { kind: "last_lap_short" },
      ]);
      expect(at({ lap: 20, fuel: short }, 60)).toEqual([]);
      // With someone close the report still comes, without the fuel.
      const other = race(1);
      other.at({ lap: 19 });
      const said = other.at({
        lap: 20,
        fuel: short,
        ahead: { ...gap(3), closing: false },
      });
      expect(kinds(said)).toEqual(["last_lap_short", "report"]);
      expect(said[1]).toMatchObject({ kind: "report", fuel: null });
    });

    it("waits until the plan is sure, and says nothing in the pits or without one", () => {
      const { picker } = race();
      const facts = { ...QUIET, lap: 20, fuel: short };
      picker.see(facts, 0);
      expect(picker.next(facts, 0, "nothing")).toBeNull();
      const gone = { ...QUIET, lap: 20, hasStrategy: false, fuel: null };
      picker.see(facts, 2100);
      expect(picker.next(gone, 2100, "nothing")).toBeNull();
      expect(race().at({ lap: 20, fuel: short, onPitRoad: true })).toEqual([]);
    });

    it("comes after all when the data stopped before it was heard", () => {
      for (const reached of [
        "waiting",
        "cut off",
        "heard",
        "heard late",
      ] as const) {
        const { picker } = race();
        const facts = { ...QUIET, lap: 20, fuel: short };
        picker.see(facts, 0);
        picker.see(facts, 2100);
        if (reached !== "waiting") {
          expect(picker.next(facts, 2100, "nothing")?.callout.kind).toBe(
            "last_lap_short",
          );
        } else {
          // Something urgent is being spoken all the while.
          expect(picker.next(facts, 2100, "urgent")).toBeNull();
        }
        if (reached === "heard") {
          picker.heard();
        }
        const lost = { ...facts, live: false };
        picker.see(lost, 3000);
        // The voice goes on without data, and ends one way or the other.
        if (reached === "cut off") {
          picker.unheard();
        } else if (reached === "heard late") {
          picker.heard();
        }
        expect(picker.next(lost, 3000, "nothing")?.callout.kind).toBe(
          "lost_data",
        );
        picker.heard();
        // Back on the same lap, and still short.
        picker.see(facts, 4000);
        expect(picker.next(facts, 4000, "nothing")).toBeNull();
        picker.see(facts, 6100);
        expect(
          picker.next(facts, 6100, "nothing")?.callout.kind ?? null,
          reached,
        ).toBe(reached.startsWith("heard") ? null : "last_lap_short");
      }
    });

    it("comes again in the next race on the same lap", () => {
      const { at, picker } = race();
      const last = { lap: 20, fuel: short };
      expect(kinds(at(last))).toEqual(["last_lap_short"]);
      picker.heard();
      at({ lap: 1 });
      expect(kinds(at(last, 60))).toEqual(["last_lap_short"]);
    });

    it("is given up after the second try, for that lap", () => {
      const { picker } = race();
      const facts = { ...QUIET, lap: 20, fuel: short };
      picker.see(facts, 0);
      for (const atMs of [2100, 2200]) {
        picker.see(facts, atMs);
        expect(picker.next(facts, atMs, "nothing")?.callout.kind).toBe(
          "last_lap_short",
        );
        picker.unheard();
      }
      for (let atMs = 3000; atMs < 60_000; atMs += 1000) {
        picker.see(facts, atMs);
        expect(picker.next(facts, atMs, "nothing")).toBeNull();
      }
    });

    it("is tried once more when nobody heard it", () => {
      const { picker } = race();
      const facts = { ...QUIET, lap: 20, fuel: short };
      picker.see(facts, 0);
      picker.see(facts, 2100);
      const call = picker.next(facts, 2100, "nothing");
      expect(call?.callout.kind).toBe("last_lap_short");
      expect(picker.unheard()).toBe(true);
      expect(picker.next(facts, 2200, "nothing")).toEqual(call);
      expect(picker.unheard()).toBe(false);
    });
  });

  it("knows that the winner's race ends as the flag comes out", () => {
    const after = { lap: 20, flags: ["checkered"] as const, fuel: stopIn(0) };
    const won = race(1);
    won.at({ lap: 19, leading: true });
    expect(kinds(won.at({ ...after, leading: true }))).toEqual(["checkered"]);
    // A car behind that crossed the line just before still has a lap to go.
    const behind = race(1);
    behind.at({ lap: 19 });
    expect(kinds(behind.at(after))).toContain("stop");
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

  it("says that only the plan stopped, and starts afresh when it is back", () => {
    const { at } = race(1);
    const plan = { fuel: stopIn(1), behind: gap(1) };
    const noPlan = { hasStrategy: false, fuel: null, behind: null };
    at({ lap: 5, fuel: stopIn(4) });
    expect(kinds(at({ lap: 5, ...noPlan }))).toEqual(["lost_plan"]);
    expect(at({ lap: 6, ...noPlan }, 60)).toEqual([]);
    expect(kinds(at({ lap: 6, ...noPlan, flags: ["red"] }))).toEqual(["red"]);
    expect(kinds(at({ lap: 6, ...plan }))).toEqual(["closing_behind", "stop"]);
    // A session without any plan yet has lost nothing.
    expect(race().at(noPlan)).toEqual([]);
  });

  it("does not trust what it saw before the data stopped", () => {
    const { picker } = race();
    const dry = { ...QUIET, fuel: fuel({ dryBeforeNextPit: true }) };
    picker.see(dry, 0);
    picker.see({ ...dry, live: false }, 1000);
    picker.next({ ...dry, live: false }, 1000, "nothing");
    picker.see(dry, 5000);
    expect(picker.next(dry, 5000, "nothing")).toBeNull();
    picker.see(dry, 7000);
    expect(picker.next(dry, 7000, "nothing")?.callout.kind).toBe("runs_dry");
  });

  it("does not bring back a stop that the data-loss warning cut off", () => {
    const { picker } = race();
    const facts = { ...QUIET, fuel: stopIn(1) };
    picker.see(facts, 0);
    picker.see(facts, 2500);
    expect(picker.next(facts, 2500, "nothing")?.callout.kind).toBe("stop");
    const lost = { ...facts, live: false };
    picker.see(lost, 4000);
    expect(picker.next(lost, 4000, "ordinary")?.callout.kind).toBe("lost_data");
    for (const atMs of [6000, 7000, 60_000]) {
      picker.see(lost, atMs);
      expect(picker.next(lost, atMs, "nothing")).toBeNull();
    }
    // It was cut off, so it is called once more when the data has been back
    // for long enough to trust.
    picker.see(facts, 61_000);
    expect(picker.next(facts, 61_000, "nothing")).toBeNull();
    picker.see(facts, 63_000);
    expect(picker.next(facts, 63_000, "nothing")?.callout.kind).toBe("stop");
    picker.see(facts, 70_000);
    expect(picker.next(facts, 70_000, "nothing")).toBeNull();
  });

  it("says nothing but that while the data is gone, whatever came before", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    const chance = (share: number) => random() < share;
    const said = new Map<string, number>();
    for (let run = 0; run < 200; run += 1) {
      const { picker } = race(1);
      let speaking: "nothing" | "ordinary" | "urgent" = "nothing";
      let lap = 5;
      let live = true;
      for (let i = 0; i < 200; i += 1) {
        live = chance(0.05) ? !live : live;
        lap += chance(0.05) ? 1 : 0;
        const facts: CalloutFacts = {
          ...QUIET,
          live,
          lap,
          lapDistPct: random(),
          fuel: chance(0.1)
            ? null
            : {
                ...stopIn(Math.floor(random() * 5), lap + 1),
                canFinish: chance(0.1),
                dryBeforeNextPit: chance(0.3),
              },
          behind: chance(0.3) ? gap(1) : null,
          flags: chance(0.1) ? ["yellow"] : [],
        };
        picker.see(facts, i * 700);
        const next = picker.next(facts, i * 700, speaking);
        if (next !== null) {
          const { kind } = next.callout;
          expect(live || kind === "lost_data", `run ${run}, ${kind}`).toBe(
            true,
          );
          said.set(kind, (said.get(kind) ?? 0) + 1);
          speaking = next.urgent ? "urgent" : "ordinary";
        } else if (chance(0.4)) {
          speaking = "nothing";
        }
      }
    }
    // The runs did reach the calls that matter.
    for (const kind of ["stop", "lost_data", "flag", "runs_dry", "report"]) {
      expect(said.get(kind) ?? 0, kind).toBeGreaterThan(20);
    }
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
      "closing_behind",
      "stop",
    ]);
    expect(at({ lap: 20, ...facts })).toEqual([]);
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
  const NOW = Date.UTC(2026, 11, 3, 12);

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
      strategySentAt: NOW,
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
      NOW,
    );
    expect(facts.ahead).toMatchObject({ carIdx: 2, seconds: 1.5 });
    expect(facts.behind).toMatchObject({ carIdx: 4, seconds: 0.8 });
    expect(JSON.stringify(facts)).not.toContain("Named");
  });

  it("gives no gap while the session's details can't be read", () => {
    const state = stateWith([rival({ classPosition: 2, gapToPlayerS: 1.5 })]);
    expect(calloutFacts(state, NOW).ahead).not.toBeNull();
    expect(
      calloutFacts({ ...state, sessionInfoUnreadable: true }, NOW).ahead,
    ).toBeNull();
  });

  it("gives no gap outside a race, where the order is by best lap", () => {
    const info = live("session.info", 0).payload;
    const of = (type: "practice" | "qualify" | "race" | "unknown") =>
      calloutFacts(
        {
          ...stateWith([rival({ classPosition: 2, gapToPlayerS: 1.5 })]),
          sessionInfo: { ...info, session: { ...info.session, type } },
        },
        NOW,
      ).ahead;
    expect(of("practice")).toBeNull();
    expect(of("qualify")).toBeNull();
    expect(of("race")).not.toBeNull();
    expect(of("unknown")).not.toBeNull();
  });

  it("gives no gap when the order and the timing disagree", () => {
    const facts = calloutFacts(
      stateWith([
        rival({ classPosition: 2, gapToPlayerS: -0.1 }),
        rival({ classPosition: 4, gapToPlayerS: null }),
      ]),
      NOW,
    );
    expect([facts.ahead, facts.behind]).toEqual([null, null]);
  });

  it("gives each part only while its own messages come", () => {
    const state = {
      ...stateWith([rival({ classPosition: 2, gapToPlayerS: 1.5 })]),
      status: "open" as const,
      snapshot: live("domain.snapshot", 0).payload,
      snapshotSentAt: NOW,
    };
    const old = NOW - 10_000;
    const both = calloutFacts(state, NOW);
    expect(both).toMatchObject({ live: true, hasStrategy: true });
    expect([both.fuel, both.ahead]).not.toContain(null);

    const oldPlan = calloutFacts({ ...state, strategySentAt: old }, NOW);
    expect(oldPlan).toMatchObject({ live: true, hasStrategy: false });
    expect([oldPlan.fuel, oldPlan.ahead, oldPlan.behind]).toEqual([
      null,
      null,
      null,
    ]);
    const oldCar = calloutFacts({ ...state, snapshotSentAt: old }, NOW);
    expect(oldCar).toMatchObject({ live: false, hasStrategy: true });
    const ended = calloutFacts({ ...state, status: "ended" }, NOW);
    expect(ended).toMatchObject({ live: false, hasStrategy: false });
  });

  it("takes the known fuel use while there is no plan", () => {
    const { payload } = live("strategy.recommendation", 0);
    const known = {
      litersPerLap: 2.5,
      lapsUntilEmpty: 2.1,
      source: "last_stint" as const,
      canFinish: false,
      nextStop: { inLap: 8, lapsFromNow: 1, addLiters: 20 },
    };
    const facts = calloutFacts(
      {
        ...initialLiveState(null),
        strategySentAt: NOW,
        strategy: {
          ...payload,
          fuel: {
            status: "insufficient_data",
            litersRemaining: 5,
            litersPerLap: null,
            known,
          },
        },
      },
      NOW,
    );
    expect(facts.fuel).toEqual({
      ...known,
      rough: true,
      followsLeader: false,
    });
  });

  it("calls a full course caution once, without its yellow", () => {
    const snapshot = live("domain.snapshot", 0).payload;
    const facts = calloutFacts(
      {
        ...initialLiveState(null),
        snapshotSentAt: NOW,
        snapshot: { ...snapshot, flags: ["yellow", "caution", "white"] },
      },
      NOW,
    );
    expect(facts.flags).toEqual(["caution", "white"]);
  });
});
