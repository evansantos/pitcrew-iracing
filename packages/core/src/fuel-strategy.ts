/**
 * Fuel to finish and multi-stop plan (EVA-18, C-03).
 *
 * Everything here is liters, laps and seconds. Nothing is hardcoded about a car
 * or a track: tank size, fuel per lap, pit-lane loss and fill rate all come in
 * as inputs, and a missing input turns into an `insufficient_data` result or a
 * null field, never a guess. The UI and the AI show these results; they do not
 * recalculate them.
 *
 * Lap positions: lap N runs from position N (crossing the line to start it) to
 * N + 1. A car on lap 10 at half distance is at position 10.5.
 */

/** Per-stint median of completed green-lap fuel deltas, from the lap tracker (EVA-17). */
export interface FuelPerLapSample {
  liters: number;
  /** Completed laps behind the median. */
  laps: number;
  /** The last lap that fed the median. */
  lastSampleLap: number;
  /** Which laps `liters` comes from. Defaults to the whole stint. */
  basis?: "stint" | "recent";
}

/** Where a car is on its lap, and how long its laps take. */
export interface LapClock {
  /** Average green lap in seconds. Null when not known yet. */
  lapTimeS: number | null;
  /** Progress through the current lap, 0 to 1. */
  lapFraction: number;
}

export type RaceDistance =
  | {
      kind: "laps";
      /** Laps still to finish, counting the one in progress (lap 10 of 40 is 31). */
      lapsRemaining: number;
    }
  | {
      kind: "timed";
      secondsRemaining: number;
      /** The overall leader decides when a timed race ends, not the player. */
      leader: LapClock;
    };

export interface FuelStrategyInput {
  currentLap: number;
  /** Player's average green lap and progress through the current lap. */
  player: LapClock;
  /** Live `FuelLevel`. */
  fuelLiters: number;
  /** Usable tank size for this car, after any restriction. */
  tankLiters: number;
  fuelPerLap: FuelPerLapSample | null;
  distance: RaceDistance;
  /**
   * Fuel to keep in the tank at every point. Defaults to 0. Not asked for on
   * the last lap when the fuel on board reaches the flag.
   */
  reserveLiters?: number;
  /** Pit-lane loss measured from this driver's own stops at this track. */
  pitLaneLossS?: number | null;
  /** Fill rate measured for this car, liters per second. */
  fillRateLps?: number | null;
  /** Fewer completed laps than this is not enough to plan on. Defaults to 2. */
  minSampleLaps?: number;
  /** A median older than this many laps is stale. Defaults to 3. */
  maxSampleAgeLaps?: number;
}

export type InsufficientReason =
  | "no_fuel_per_lap"
  | "too_few_sample_laps"
  | "stale_fuel_per_lap"
  | "unknown_player_lap_time"
  | "unknown_leader_lap_time"
  | "tank_below_one_lap"
  | "invalid_input";

/** Stated with every plan so the UI and the AI can explain where it came from. */
export type FuelAssumption =
  | "fuel_per_lap_is_stint_median"
  | "fuel_per_lap_is_recent_laps"
  | "reserve_kept"
  | "timed_race_ends_at_leader_first_crossing_after_zero"
  | "player_laps_follow_leader_finish"
  | "player_still_on_leaders_last_lap"
  | "stops_as_late_as_possible"
  | "pit_time_unknown_until_measured";

export interface FuelStop {
  /** The in-lap: pit at the end of this lap. */
  inLap: number;
  /** Fuel in the tank arriving at the stop. */
  arrivingLiters: number;
  /** Fuel to add, capped at tank size minus fuel on board at the stop. */
  addLiters: number;
  /** Pit-lane loss plus fill time. Null until both are measured. */
  stopSeconds: number | null;
}

export interface FuelPlan {
  status: "ok";
  fuelPerLapLiters: number;
  /** Laps still to drive, as distance (lap 10 of 40 at the line is 31). */
  distanceLaps: number;
  /** Whole laps the player will start before the flag, counting the current one. */
  lapsRemaining: number;
  /** Fuel to reach the flag from here, reserve included. */
  fuelToFinishLiters: number;
  /** Reserve this plan keeps. Zero on a last lap the fuel on board covers. */
  reserveLiters: number;
  /**
   * How much of the reserve asked for the fuel on board would leave out at the
   * flag, also on a last lap that does not keep it. Above zero without a stop
   * when it is within `RESERVE_TOLERANCE`: no stop and a full reserve are
   * different facts.
   */
  reserveShortLiters: number;
  /**
   * True on a last lap that reaches the flag, but with more of the reserve
   * missing than `RESERVE_TOLERANCE`. No stop is worth it. Saving fuel is.
   */
  lastLapShortOfReserve: boolean;
  /** Fuel to add across all stops. Zero when no stop is needed. */
  fuelToAddLiters: number;
  /** Laps the fuel on board lasts, down to an empty tank. */
  lapsOfFuel: number;
  /** The lap on which the tank runs dry. Null when the fuel on board reaches the flag. */
  dryOnLap: number | null;
  /** True when the tank runs dry before the next chance to pit. */
  dryBeforeNextPit: boolean;
  stops: FuelStop[];
  assumptions: FuelAssumption[];
}

export interface FuelInsufficient {
  status: "insufficient_data";
  reasons: InsufficientReason[];
}

export type FuelStrategyResult = FuelPlan | FuelInsufficient;

const EPSILON = 1e-9;

/** Green laps needed behind a median before it is planned on. */
export const MIN_SAMPLE_LAPS = 2;

/**
 * Reserve the live plan keeps, in laps of fuel. A plan aimed at the median
 * alone runs dry about as often as not. In simulated races with 3% fuel
 * noise per lap the worst shortage was about 0.4 lap.
 */
export const DEFAULT_RESERVE_LAPS = 0.5;

/**
 * Share of the reserve that may be missing before a stop is planned. Fuel
 * drifts by a few hundredths of a liter after every fill, and that must not
 * call for another stop. With the default reserve this is 0.1 lap, which
 * leaves the 0.4 lap the reserve is there for.
 */
export const RESERVE_TOLERANCE = 0.2;

/**
 * `DEFAULT_RESERVE_LAPS` in liters, smaller when the tank holds less than a
 * lap and the reserve, so a small tank still gets a plan.
 */
export function defaultReserveLiters(
  litersPerLap: number,
  tankLiters: number,
): number {
  return Math.max(
    0,
    Math.min(DEFAULT_RESERVE_LAPS * litersPerLap, tankLiters - litersPerLap),
  );
}

/**
 * Leader line crossings left, assuming the race ends at the leader's first
 * crossing at or after the clock reaches zero. A crossing just before zero
 * therefore adds one more lap. Returns the seconds until that last crossing.
 */
export function timedRaceEndSeconds(
  secondsRemaining: number,
  leader: { lapTimeS: number; lapFraction: number },
): number {
  const toLine = (1 - leader.lapFraction) * leader.lapTimeS;
  if (toLine + EPSILON >= secondsRemaining) {
    return toLine;
  }
  const extraLaps = Math.ceil(
    (secondsRemaining - toLine - EPSILON) / leader.lapTimeS,
  );
  return toLine + extraLaps * leader.lapTimeS;
}

/** Player line crossings until the first one at or after `endSeconds`. */
export function playerLapsToFlag(
  endSeconds: number,
  player: { lapTimeS: number; lapFraction: number },
): number {
  const toLine = (1 - player.lapFraction) * player.lapTimeS;
  if (toLine + EPSILON >= endSeconds) {
    return 1;
  }
  return 1 + Math.ceil((endSeconds - toLine - EPSILON) / player.lapTimeS);
}

function isFiniteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function isFraction(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value < 1;
}

export function planFuel(input: FuelStrategyInput): FuelStrategyResult {
  const askedReserve = input.reserveLiters ?? 0;
  const minSampleLaps = input.minSampleLaps ?? MIN_SAMPLE_LAPS;
  const maxSampleAgeLaps = input.maxSampleAgeLaps ?? 3;
  const reasons: InsufficientReason[] = [];

  const validInput =
    Number.isInteger(input.currentLap) &&
    input.currentLap >= 0 &&
    isFraction(input.player.lapFraction) &&
    isFiniteNonNegative(input.fuelLiters) &&
    Number.isFinite(input.tankLiters) &&
    input.tankLiters > 0 &&
    input.fuelLiters <= input.tankLiters + EPSILON &&
    isFiniteNonNegative(askedReserve) &&
    askedReserve < input.tankLiters &&
    (input.distance.kind === "laps"
      ? Number.isInteger(input.distance.lapsRemaining) &&
        input.distance.lapsRemaining >= 0
      : isFiniteNonNegative(input.distance.secondsRemaining) &&
        isFraction(input.distance.leader.lapFraction));
  if (!validInput) {
    return { status: "insufficient_data", reasons: ["invalid_input"] };
  }

  const sample = input.fuelPerLap;
  if (sample === null) {
    reasons.push("no_fuel_per_lap");
  } else if (!(Number.isFinite(sample.liters) && sample.liters > 0)) {
    return { status: "insufficient_data", reasons: ["invalid_input"] };
  } else {
    if (sample.laps < minSampleLaps) {
      reasons.push("too_few_sample_laps");
    }
    if (input.currentLap - sample.lastSampleLap > maxSampleAgeLaps) {
      reasons.push("stale_fuel_per_lap");
    }
    if (sample.liters > input.tankLiters - askedReserve + EPSILON) {
      reasons.push("tank_below_one_lap");
    }
  }

  let lapsRemaining = 0;
  const assumptions: FuelAssumption[] = [];
  if (input.distance.kind === "laps") {
    lapsRemaining = input.distance.lapsRemaining;
  } else {
    const leaderLap = input.distance.leader.lapTimeS;
    const playerLap = input.player.lapTimeS;
    if (leaderLap === null || !(leaderLap > 0)) {
      reasons.push("unknown_leader_lap_time");
    }
    if (playerLap === null || !(playerLap > 0)) {
      reasons.push("unknown_player_lap_time");
    }
    if (
      leaderLap !== null &&
      leaderLap > 0 &&
      playerLap !== null &&
      playerLap > 0
    ) {
      const end = timedRaceEndSeconds(input.distance.secondsRemaining, {
        lapTimeS: leaderLap,
        lapFraction: input.distance.leader.lapFraction,
      });
      lapsRemaining = playerLapsToFlag(end, {
        lapTimeS: playerLap,
        lapFraction: input.player.lapFraction,
      });
      assumptions.push(
        "timed_race_ends_at_leader_first_crossing_after_zero",
        "player_laps_follow_leader_finish",
      );
    }
  }

  if (reasons.length > 0 || sample === null) {
    return { status: "insufficient_data", reasons };
  }

  const perLap = sample.liters;
  const distanceLaps = Math.max(0, lapsRemaining - input.player.lapFraction);
  // On the last lap, or with the flag taken, the next line is the finish: a
  // stop for reserve alone is pointless. A car that is short, as one stopped
  // in a stall past the line can be, is still told to take the reserve too.
  const reserve =
    lapsRemaining <= 1 && input.fuelLiters + EPSILON >= distanceLaps * perLap
      ? 0
      : askedReserve;
  const tolerance = reserve * RESERVE_TOLERANCE + EPSILON;
  const position = input.currentLap + input.player.lapFraction;
  const finish = position + distanceLaps;
  const fuelToFinish = distanceLaps * perLap + reserve;
  const lapsOfFuel = input.fuelLiters / perLap;
  const dryPosition = position + lapsOfFuel;
  const dryOnLap =
    dryPosition + EPSILON >= finish ? null : Math.floor(dryPosition);
  const dryBeforeNextPit =
    dryOnLap !== null && dryPosition + EPSILON < Math.floor(position) + 1;

  const pitLoss = input.pitLaneLossS ?? null;
  const fillRate = input.fillRateLps ?? null;
  const pitTimeKnown =
    pitLoss !== null && pitLoss >= 0 && fillRate !== null && fillRate > 0;

  const stops: FuelStop[] = [];
  let at = position;
  let fuel = input.fuelLiters;
  while ((finish - at) * perLap + reserve > fuel + tolerance) {
    const reach = at + Math.max(0, fuel - reserve) / perLap;
    // Pit at the last line crossing the car can reach, but always after `at`.
    let stopAt = Math.floor(reach + EPSILON);
    if (stopAt <= at + EPSILON) {
      stopAt = Math.floor(at) + 1;
    }
    const arriving = Math.max(0, fuel - (stopAt - at) * perLap);
    const needed = (finish - stopAt) * perLap + reserve - arriving;
    const add = Math.min(input.tankLiters - arriving, needed);
    stops.push({
      inLap: stopAt - 1,
      arrivingLiters: arriving,
      addLiters: add,
      stopSeconds:
        pitTimeKnown && pitLoss !== null && fillRate !== null
          ? pitLoss + add / fillRate
          : null,
    });
    at = stopAt;
    fuel = arriving + add;
  }

  assumptions.push(
    sample.basis === "recent"
      ? "fuel_per_lap_is_recent_laps"
      : "fuel_per_lap_is_stint_median",
  );
  if (reserve > 0) {
    assumptions.push("reserve_kept");
  }
  if (stops.length > 0) {
    assumptions.push("stops_as_late_as_possible");
    if (!pitTimeKnown) {
      assumptions.push("pit_time_unknown_until_measured");
    }
  }

  const reserveShortLiters =
    distanceLaps === 0
      ? 0
      : Math.min(
          askedReserve,
          Math.max(0, distanceLaps * perLap + askedReserve - input.fuelLiters),
        );

  return {
    status: "ok",
    fuelPerLapLiters: perLap,
    distanceLaps,
    lapsRemaining,
    fuelToFinishLiters: fuelToFinish,
    reserveLiters: reserve,
    reserveShortLiters,
    lastLapShortOfReserve:
      reserve < askedReserve &&
      reserveShortLiters > askedReserve * RESERVE_TOLERANCE + EPSILON,
    fuelToAddLiters:
      stops.length === 0 ? 0 : Math.max(0, fuelToFinish - input.fuelLiters),
    lapsOfFuel,
    dryOnLap,
    dryBeforeNextPit,
    stops,
    assumptions,
  };
}
