import { describe, expect, it } from "vitest";
import {
  defaultReserveLiters,
  type FuelPlan,
  type FuelStrategyInput,
  type FuelStrategyResult,
  planFuel,
  playerLapsToFlag,
  timedRaceEndSeconds,
} from "./fuel-strategy.js";

// Every expected number below is worked out by hand in the comment above it,
// not taken from the legacy fuel service.

function lapRace(
  overrides: Partial<FuelStrategyInput> = {},
): FuelStrategyInput {
  return {
    currentLap: 10,
    player: { lapTimeS: 100, lapFraction: 0 },
    fuelLiters: 20,
    tankLiters: 100,
    fuelPerLap: { liters: 3, laps: 5, lastSampleLap: 9 },
    distance: { kind: "laps", lapsRemaining: 31 },
    ...overrides,
  };
}

function plan(result: FuelStrategyResult): FuelPlan {
  if (result.status !== "ok") {
    throw new Error(`expected a plan, got ${result.reasons.join(", ")}`);
  }
  return result;
}

describe("planFuel, lap-limited race", () => {
  it("lap 10 of 40, 20 L, 3 L/lap: dry on lap 16, one stop at the end of lap 15", () => {
    // 20 / 3 = 6.67 laps from position 10.0, so dry at 16.67, during lap 16.
    // Laps 10..40 are 31 laps, 93 L. The last line the car reaches is 16, so
    // the in-lap is 15. It arrives with 20 - 6 * 3 = 2 L and needs
    // 25 laps * 3 = 75 L from there, so it adds 73 L.
    const result = plan(planFuel(lapRace()));
    expect(result.dryOnLap).toBe(16);
    expect(result.dryBeforeNextPit).toBe(false);
    expect(result.lapsOfFuel).toBeCloseTo(6.667, 3);
    expect(result.fuelToFinishLiters).toBeCloseTo(93, 9);
    expect(result.fuelToAddLiters).toBeCloseTo(73, 9);
    expect(result.stops).toHaveLength(1);
    expect(result.stops[0]?.inLap).toBe(15);
    expect(result.stops[0]?.arrivingLiters).toBeCloseTo(2, 9);
    expect(result.stops[0]?.addLiters).toBeCloseTo(73, 9);
  });

  it("caps each fill at tank size minus fuel on board at the stop", () => {
    // Same race with a 30 L tank.
    // Stop 1: in-lap 15, arrives with 2 L, room for 30 - 2 = 28 L (not 30).
    // Leaves line 16 with 30 L, 10 laps of fuel, dry at 26: in-lap 25,
    // arrives with 0 L, adds 30 L.
    // Leaves line 26 with 30 L, dry at 36: in-lap 35, arrives with 0 L.
    // Line 36 to the flag at 41 is 5 laps, 15 L.
    // 28 + 30 + 15 = 73 L, the same total as the one-stop plan.
    const result = plan(planFuel(lapRace({ tankLiters: 30 })));
    expect(result.stops.map((stop) => stop.inLap)).toEqual([15, 25, 35]);
    expect(result.stops[0]?.addLiters).toBeCloseTo(28, 9);
    expect(result.stops[1]?.addLiters).toBeCloseTo(30, 9);
    expect(result.stops[2]?.addLiters).toBeCloseTo(15, 9);
    const added = result.stops.reduce((sum, stop) => sum + stop.addLiters, 0);
    expect(added).toBeCloseTo(73, 9);
  });

  it("needs no stop when the fuel on board reaches the flag", () => {
    // Lap 38 of 40 at the line: 3 laps, 9 L, with 20 L on board.
    const result = plan(
      planFuel(
        lapRace({
          currentLap: 38,
          fuelPerLap: { liters: 3, laps: 5, lastSampleLap: 37 },
          distance: { kind: "laps", lapsRemaining: 3 },
        }),
      ),
    );
    expect(result.dryOnLap).toBeNull();
    expect(result.stops).toEqual([]);
    expect(result.fuelToAddLiters).toBe(0);
    expect(result.assumptions).not.toContain("stops_as_late_as_possible");
  });

  it("counts only the distance left in the current lap", () => {
    // Lap 10 at 0.5, 31 laps to finish counting lap 10: 30.5 laps, 91.5 L.
    // Dry at 10.5 + 6.67 = 17.17, so the in-lap is 16.
    const result = plan(
      planFuel(lapRace({ player: { lapTimeS: 100, lapFraction: 0.5 } })),
    );
    expect(result.distanceLaps).toBeCloseTo(30.5, 9);
    expect(result.fuelToFinishLiters).toBeCloseTo(91.5, 9);
    expect(result.dryOnLap).toBe(17);
    expect(result.stops[0]?.inLap).toBe(16);
  });

  it("holds the reserve back at every point", () => {
    // 2 L reserve: 18 usable liters, 6 laps, dry at 16.0, so the in-lap is 15
    // and it arrives with 2 L. Needs (41 - 16) * 3 + 2 = 77 L at line 16,
    // so it adds 75 L. Fuel to finish is 93 + 2 = 95 L.
    const result = plan(planFuel(lapRace({ reserveLiters: 2 })));
    expect(result.fuelToFinishLiters).toBeCloseTo(95, 9);
    expect(result.dryOnLap).toBe(16);
    expect(result.stops[0]?.inLap).toBe(15);
    expect(result.stops[0]?.arrivingLiters).toBeCloseTo(2, 9);
    expect(result.stops[0]?.addLiters).toBeCloseTo(75, 9);
    expect(result.assumptions).toContain("reserve_kept");
  });

  it("counts laps of fuel and the dry point to an empty tank, not to the reserve", () => {
    // Lap 10 at 0.5 with 2 L and a 1.5 L reserve: 2 / 3 = 0.67 lap of fuel,
    // dry at 11.17. The next line, at 11, is still in reach.
    const result = plan(
      planFuel(
        lapRace({
          fuelLiters: 2,
          reserveLiters: 1.5,
          player: { lapTimeS: 100, lapFraction: 0.5 },
        }),
      ),
    );
    expect(result.lapsOfFuel).toBeCloseTo(2 / 3, 9);
    expect(result.dryOnLap).toBe(11);
    expect(result.dryBeforeNextPit).toBe(false);
  });

  it("asks for no reserve on a last lap the fuel on board covers", () => {
    const last = (fuelLiters: number, lapsRemaining = 1) =>
      plan(
        planFuel(
          lapRace({
            fuelLiters,
            reserveLiters: 1.5,
            player: { lapTimeS: 100, lapFraction: 0.2 },
            distance: { kind: "laps", lapsRemaining },
          }),
        ),
      );
    // 0.8 lap to go is 2.4 L. 2.5 L reaches the flag.
    expect(last(2.5)).toMatchObject({
      stops: [],
      fuelToAddLiters: 0,
      reserveLiters: 0,
    });
    expect(last(2.5).assumptions).not.toContain("reserve_kept");
    // 2 L does not: 0.4 L short, plus the 1.5 L reserve.
    expect(last(2).stops).toHaveLength(1);
    expect(last(2).fuelToAddLiters).toBeCloseTo(1.9, 9);
    // A lap earlier 1.8 laps, 5.4 L, are left: 5.5 L does not cover the
    // reserve, so 5.4 + 1.5 - 5.5 = 1.4 L is still asked for.
    expect(last(5.5, 2).fuelToAddLiters).toBeCloseTo(1.4, 9);
    // Flag taken: nothing left to drive, even on an empty tank.
    expect(last(0, 0)).toMatchObject({ stops: [], fuelToAddLiters: 0 });
  });

  it("says on the last lap when more than a fifth of the reserve is missing", () => {
    const warns = (
      fuelLiters: number,
      lapsRemaining = 1,
      reserveLiters = 1.5,
    ) => {
      const { stops, lastLapShortOfReserve } = plan(
        planFuel(
          lapRace({
            fuelLiters,
            reserveLiters,
            distance: { kind: "laps", lapsRemaining },
          }),
        ),
      );
      return [stops.length, lastLapShortOfReserve];
    };
    // 3 L to the flag and 1.5 L of reserve. 0.3 L of it may be missing.
    expect(warns(4.5)).toEqual([0, false]);
    expect(warns(4.2)).toEqual([0, false]);
    expect(warns(4.19)).toEqual([0, true]);
    expect(warns(3)).toEqual([0, true]);
    // Short of the flag itself, or with laps to go, a stop is planned instead.
    expect(warns(2.9)).toEqual([1, false]);
    expect(warns(7, 2)).toEqual([1, false]);
    // Nothing to save for without a reserve, or once the flag is taken.
    expect(warns(3, 1, 0)).toEqual([0, false]);
    expect(warns(0, 0)).toEqual([0, false]);
  });

  it("judges the last lap by the fuel use it plans on, not always the median", () => {
    // 0.2 lap to go with 0.7 L on board.
    const last = (liters: number, basis: "stint" | "recent") =>
      plan(
        planFuel(
          lapRace({
            fuelLiters: 0.7,
            reserveLiters: 1.5,
            fuelPerLap: { liters, laps: 6, lastSampleLap: 9, basis },
            player: { lapTimeS: 100, lapFraction: 0.8 },
            distance: { kind: "laps", lapsRemaining: 1 },
          }),
        ),
      );
    // At the median of 3 L that takes 0.6 L: enough, and no reserve is asked.
    expect(last(3, "stint")).toMatchObject({ stops: [], reserveLiters: 0 });
    // At the 4 L of the last laps it takes 0.8 L. That is short.
    expect(last(4, "recent").stops).toHaveLength(1);
    expect(last(4, "recent").reserveLiters).toBe(1.5);
  });

  it("does not call a stop for a sliver of the reserve", () => {
    // Three laps, 9 L, plus a 1.5 L reserve is 10.5 L. A fifth of the
    // reserve, 0.3 L, may be missing.
    const with3Laps = (fuelLiters: number, reserveLiters = 1.5) =>
      plan(
        planFuel(
          lapRace({
            fuelLiters,
            reserveLiters,
            distance: { kind: "laps", lapsRemaining: 3 },
          }),
        ),
      );
    expect(with3Laps(10.25)).toMatchObject({ stops: [], fuelToAddLiters: 0 });
    // Past that, the whole shortage is asked for: 10.5 - 10.1 = 0.4 L.
    expect(with3Laps(10.1).stops).toHaveLength(1);
    expect(with3Laps(10.1).fuelToAddLiters).toBeCloseTo(0.4, 9);
    // With no reserve, nothing may be missing.
    expect(with3Laps(8.99, 0).stops).toHaveLength(1);
  });

  it("tells no stop apart from a reserve that is met", () => {
    const facts = (input: Parameters<typeof lapRace>[0]) => {
      const { stops, dryOnLap, reserveLiters, reserveShortLiters } = plan(
        planFuel(lapRace({ reserveLiters: 1.5, ...input })),
      );
      return [
        stops.length === 0,
        dryOnLap === null,
        reserveLiters,
        expect.closeTo(reserveShortLiters, 9),
      ];
    };
    const threeLaps = { kind: "laps", lapsRemaining: 3 } as const;
    // 9 L to the flag and 1.5 L of reserve. 0.3 L of it may be missing.
    for (const [fuelLiters, noStop, reaches, short] of [
      [10.6, true, true, 0],
      [10.5, true, true, 0],
      [10.3, true, true, 0.2],
      [10.2, true, true, 0.3],
      [10.19, false, true, 0.31],
      [9, false, true, 1.5],
      // All of the reserve, and more: that is fuel to add.
      [8, false, false, 1.5],
    ] as const) {
      expect([noStop, reaches, 1.5, short], `${fuelLiters} L`).toEqual(
        facts({ fuelLiters, distance: threeLaps }),
      );
    }
    // On the last lap the plan keeps no reserve, and still says what of the
    // 1.5 L is missing.
    const lastLap = { kind: "laps", lapsRemaining: 1 } as const;
    expect([true, true, 0, 1.4]).toEqual(
      facts({ fuelLiters: 3.1, distance: lastLap }),
    );
    // A tank of 4 L takes 1 L of reserve at most: 0.2 L may be missing.
    const small = {
      tankLiters: 4,
      reserveLiters: defaultReserveLiters(3, 4),
      distance: lastLap,
    };
    expect([false, false, 1, 1]).toEqual(facts({ ...small, fuelLiters: 2.9 }));
  });

  it("keeps half a lap by default, less when the tank is too small", () => {
    expect(defaultReserveLiters(3, 100)).toBe(1.5);
    // 3 L a lap in a 4 L tank leaves 1 L after the lap.
    expect(defaultReserveLiters(3, 4)).toBe(1);
    expect(defaultReserveLiters(3, 2)).toBe(0);
    const small = lapRace({ tankLiters: 4, fuelLiters: 4, reserveLiters: 1 });
    expect(planFuel(small).status).toBe("ok");
  });

  it("says when the figure comes from the recent laps", () => {
    const { assumptions } = plan(
      planFuel(
        lapRace({
          fuelPerLap: { liters: 3, laps: 5, lastSampleLap: 9, basis: "recent" },
        }),
      ),
    );
    expect(assumptions).toContain("fuel_per_lap_is_recent_laps");
    expect(assumptions).not.toContain("fuel_per_lap_is_stint_median");
  });

  it("flags a tank that runs dry before the next line", () => {
    // Lap 10 at 0.5 with 1 L: dry at 10.83, before line 11.
    const result = plan(
      planFuel(
        lapRace({
          fuelLiters: 1,
          player: { lapTimeS: 100, lapFraction: 0.5 },
        }),
      ),
    );
    expect(result.dryOnLap).toBe(10);
    expect(result.dryBeforeNextPit).toBe(true);
    expect(result.stops[0]?.inLap).toBe(10);
    expect(result.stops[0]?.arrivingLiters).toBe(0);
  });

  it("gives stop time only from a measured pit loss and fill rate", () => {
    const unmeasured = plan(planFuel(lapRace()));
    expect(unmeasured.stops[0]?.stopSeconds).toBeNull();
    expect(unmeasured.assumptions).toContain("pit_time_unknown_until_measured");

    // 24 s lane loss plus 73 L at 2.5 L/s (29.2 s) is 53.2 s.
    const measured = plan(
      planFuel(lapRace({ pitLaneLossS: 24, fillRateLps: 2.5 })),
    );
    expect(measured.stops[0]?.stopSeconds).toBeCloseTo(53.2, 9);
    expect(measured.assumptions).not.toContain(
      "pit_time_unknown_until_measured",
    );
  });
});

describe("timed race end", () => {
  it("adds one more lap when the leader crosses just before zero", () => {
    // 10 s left, leader 5 s from the line on a 100 s lap: that crossing is
    // before zero, so the race ends at the next one, 105 s from now.
    expect(timedRaceEndSeconds(10, { lapTimeS: 100, lapFraction: 0.95 })).toBe(
      105,
    );
  });

  it("ends at the crossing just after zero", () => {
    // 10 s left, leader 15 s from the line: the race ends 15 s from now.
    expect(
      timedRaceEndSeconds(10, { lapTimeS: 100, lapFraction: 0.85 }),
    ).toBeCloseTo(15, 9);
  });

  it("counts the player's laps from the leader's finish", () => {
    // Race ends 105 s from now. Player is 20 s from the line on a 100 s lap:
    // crosses at 20 s, then at 120 s, which is after 105 s. Two laps.
    expect(playerLapsToFlag(105, { lapTimeS: 100, lapFraction: 0.8 })).toBe(2);
    // On a 104 s lap from the line, the player crosses at 104 s, just before
    // the leader finishes at 105 s, so the player runs one more lap.
    expect(playerLapsToFlag(105, { lapTimeS: 104, lapFraction: 0 })).toBe(2);
  });

  it("plans fuel for a timed race from the leader's clock", () => {
    // 600 s left. Leader at 0.5 on a 100 s lap crosses at 50, 150, ... 550
    // (before zero) and 650 (after zero), so the race ends 650 s from now.
    // Player at 0.25 on a 102 s lap crosses at 76.5 + 102k; the first at or
    // after 650 is k = 6 (688.5 s), the 7th crossing. 7 laps, 6.75 laps of
    // distance, 20.25 L at 3 L/lap.
    const result = plan(
      planFuel({
        currentLap: 20,
        player: { lapTimeS: 102, lapFraction: 0.25 },
        fuelLiters: 30,
        tankLiters: 100,
        fuelPerLap: { liters: 3, laps: 8, lastSampleLap: 19 },
        distance: {
          kind: "timed",
          secondsRemaining: 600,
          leader: { lapTimeS: 100, lapFraction: 0.5 },
        },
      }),
    );
    expect(result.lapsRemaining).toBe(7);
    expect(result.distanceLaps).toBeCloseTo(6.75, 9);
    expect(result.fuelToFinishLiters).toBeCloseTo(20.25, 9);
    expect(result.stops).toEqual([]);
    expect(result.assumptions).toContain(
      "timed_race_ends_at_leader_first_crossing_after_zero",
    );
  });

  it("needs both lap times for a timed race", () => {
    const result = planFuel({
      currentLap: 20,
      player: { lapTimeS: null, lapFraction: 0.25 },
      fuelLiters: 30,
      tankLiters: 100,
      fuelPerLap: { liters: 3, laps: 8, lastSampleLap: 19 },
      distance: {
        kind: "timed",
        secondsRemaining: 600,
        leader: { lapTimeS: null, lapFraction: 0.5 },
      },
    });
    expect(result).toEqual({
      status: "insufficient_data",
      reasons: ["unknown_leader_lap_time", "unknown_player_lap_time"],
    });
  });
});

describe("insufficient data", () => {
  it("has no plan without a fuel-per-lap median", () => {
    expect(planFuel(lapRace({ fuelPerLap: null }))).toEqual({
      status: "insufficient_data",
      reasons: ["no_fuel_per_lap"],
    });
  });

  it("needs enough completed laps behind the median", () => {
    expect(
      planFuel(
        lapRace({ fuelPerLap: { liters: 3, laps: 1, lastSampleLap: 9 } }),
      ),
    ).toEqual({
      status: "insufficient_data",
      reasons: ["too_few_sample_laps"],
    });
  });

  it("calls an old median stale", () => {
    // Last sample on lap 5, now lap 10: 5 laps old, over the 3-lap default.
    expect(
      planFuel(
        lapRace({ fuelPerLap: { liters: 3, laps: 4, lastSampleLap: 5 } }),
      ),
    ).toEqual({ status: "insufficient_data", reasons: ["stale_fuel_per_lap"] });
  });

  it("refuses a tank that cannot hold one lap", () => {
    expect(
      planFuel(
        lapRace({
          tankLiters: 20,
          fuelLiters: 20,
          fuelPerLap: { liters: 25, laps: 3, lastSampleLap: 9 },
        }),
      ),
    ).toEqual({
      status: "insufficient_data",
      reasons: ["tank_below_one_lap"],
    });
  });

  it("rejects inputs that cannot be real", () => {
    for (const bad of [
      lapRace({ fuelLiters: -1 }),
      lapRace({ fuelLiters: 120 }),
      lapRace({ tankLiters: 0 }),
      lapRace({ player: { lapTimeS: 100, lapFraction: 1 } }),
      lapRace({ distance: { kind: "laps", lapsRemaining: -1 } }),
      lapRace({ fuelPerLap: { liters: 0, laps: 5, lastSampleLap: 9 } }),
      lapRace({ fuelLiters: Number.NaN }),
    ]) {
      expect(planFuel(bad)).toEqual({
        status: "insufficient_data",
        reasons: ["invalid_input"],
      });
    }
  });
});
