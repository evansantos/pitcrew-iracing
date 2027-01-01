import * as z from "zod";
import { withDriverConsent } from "./consent.js";
import { withEnvelope } from "./envelope.js";

const litersRemaining = z.number().nonnegative();

/**
 * `FuelUsePerHour` turned into liters with the car's fuel density. Sent only
 * when the frame has the rate and session info has a valid density. Shown for
 * reference; the plan above never uses it.
 */
const fuelUseRateSchema = z
  .strictObject({
    kgPerHour: z.number().nonnegative(),
    litersPerHour: z.number().nonnegative(),
    litersPerLap: z
      .number()
      .nonnegative()
      .nullable()
      .describe("Null until the player has a green lap time."),
  })
  .optional();

/** Why there is no fuel plan. The first five come from the race distance. */
export const FUEL_PLAN_REASONS = [
  "clock_not_started",
  "unlimited_time",
  "leader_unknown",
  "no_race_distance",
  "unknown_lap_time",
  "no_fuel_per_lap",
  "too_few_sample_laps",
  "stale_fuel_per_lap",
  "tank_below_one_lap",
  "no_tank_size",
  "invalid_input",
] as const;

/** What a plan takes for granted, from the core planner. */
export const FUEL_PLAN_ASSUMPTIONS = [
  "fuel_per_lap_is_stint_median",
  "fuel_per_lap_is_recent_laps",
  "reserve_kept",
  "timed_race_ends_at_leader_first_crossing_after_zero",
  "player_laps_follow_leader_finish",
  "player_still_on_leaders_last_lap",
  "stops_as_late_as_possible",
  "pit_time_unknown_until_measured",
] as const;

const nextStopSchema = z
  .strictObject({
    inLap: z
      .number()
      .int()
      .nonnegative()
      .describe("Pit at the end of this lap, counted like Lap."),
    lapsFromNow: z
      .number()
      .int()
      .nonnegative()
      .describe("0 when that is the lap in progress."),
    addLiters: z
      .number()
      .nonnegative()
      .describe("Fuel to take there, if the car stops no sooner."),
  })
  .nullable()
  .optional()
  .describe(
    "The last lap the fuel allows the next stop on, reserve kept. Null when the car can finish, and on the last lap.",
  );

const mayReachPits = z
  .boolean()
  .optional()
  .describe(
    "With dryBeforeNextPit: short of the line by so little that the pit entry, which comes before it, may still be reached.",
  );

/**
 * Fuel use known without a full plan: after a stop, from the last stint, or
 * when the race distance is unknown, as in open practice.
 */
const knownFuelUseSchema = z.strictObject({
  litersPerLap: z.number().positive(),
  lapsUntilEmpty: z.number().nonnegative(),
  source: z.enum(["this_stint", "last_stint"]),
  canFinish: z
    .boolean()
    .optional()
    .describe(
      "This and the fields below are as in a plan, worked out from this fuel use. Missing when the race distance or the tank is unknown.",
    ),
  reachesFlag: z.boolean().optional(),
  dryBeforeNextPit: z.boolean().optional(),
  mayReachPits,
  nextStop: nextStopSchema,
});

/**
 * Before the first green lap there is no per-lap burn, so the message
 * carries no recommendation. After that, the estimate fields are required.
 */
const fuelSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("insufficient_data"),
    litersRemaining,
    litersPerLap: z.null(),
    reasons: z.array(z.enum(FUEL_PLAN_REASONS)).optional(),
    known: knownFuelUseSchema.nullable().optional(),
    fuelUseRate: fuelUseRateSchema,
  }),
  z.strictObject({
    status: z.literal("estimated"),
    litersRemaining,
    litersPerLap: z.number().positive(),
    litersToAdd: z.number().nonnegative(),
    lapsUntilEmpty: z.number().nonnegative(),
    canFinish: z
      .boolean()
      .describe(
        "True when the plan has no stop: the fuel on board is expected to reach the flag with at least 80% of the reserve. reserveShortLiters says how much of it is missing.",
      ),
    reachesFlag: z
      .boolean()
      .optional()
      .describe(
        "True when the fuel on board reaches the flag, reserve or not. With canFinish false, only part of the reserve is missing.",
      ),
    reserveLiters: z
      .number()
      .nonnegative()
      .optional()
      .describe("Kept in the tank at the flag. Included in litersToAdd."),
    reserveShortLiters: z
      .number()
      .nonnegative()
      .optional()
      .describe(
        "How much of the reserve is missing at the flag with the fuel on board.",
      ),
    lastLapShortOfReserve: z
      .boolean()
      .optional()
      .describe(
        "True on the last lap when the fuel reaches the flag, no stop is planned, and more than a fifth of the reserve is missing: save fuel.",
      ),
    dryBeforeNextPit: z
      .boolean()
      .optional()
      .describe(
        "True when the fuel on board is not expected to last to the next start/finish line. Where the pit entry is, is not known, so the car may still reach it.",
      ),
    mayReachPits,
    nextStop: nextStopSchema,
    assumptions: z.array(z.enum(FUEL_PLAN_ASSUMPTIONS)).optional(),
    fuelUseRate: fuelUseRateSchema,
  }),
]);

const count = z.number().int().nonnegative();
const carIdx = z.number().int().nonnegative();
const position = z.number().int().positive();

const pitStatusSchema = z.strictObject({
  stops: count.describe(
    "Pit-lane entries seen this session, including one first seen after a gap in the data. A stop wholly inside a gap is not seen.",
  ),
  lastStopLap: z
    .number()
    .int()
    .nullable()
    .describe(
      "Lap in progress at the last pit entry, 1-based. Counted from the first lap seen when lapCountSource is inferred. Null when the car may have crossed the line unseen before the entry.",
    ),
  inPitLane: z.boolean(),
  lastPitLaneTimeS: z
    .number()
    .positive()
    .nullable()
    .describe(
      "Seconds from pit-road entry to exit on the last stop seen. Null when its entry or exit fell in a gap in the data.",
    ),
  stintLaps: count
    .nullable()
    .describe(
      "Laps on the current tyres before the lap in progress: 0 on the out lap, and on lap 1 from a race start. Null when the stint start was not seen.",
    ),
});

/** Class standing, shared by the player and every rival. */
const standingShape = {
  carIdx,
  carClass: z.string().min(1),
  overallPosition: position,
  classPosition: position.describe(
    "By race distance while a race runs, otherwise by CarIdxPosition.",
  ),
  lapCountSource: z
    .enum(["sdk", "inferred"])
    .nullable()
    .describe(
      "sdk: CarIdxLapCompleted. inferred: from position order, solved again from positions fresh at each line crossing; a car more than a lap behind every car it was seen behind reads as within a lap of them.",
    ),
  gapToClassLeaderS: z
    .number()
    .nullable()
    .describe(
      "Timing-loop gap, laps included. 0 for the class leader. Read only at a marker both cars crossed between frames at most 2 s apart: null across a gap in the data until they have.",
    ),
  intervalToCarAheadS: z
    .number()
    .nullable()
    .describe(
      "Gap to the car directly ahead in class, read like gapToClassLeaderS. Null for the leader, outside a race, and while the two cars' order and marker times disagree (they just swapped places).",
    ),
  lapsToClassLeader: count.nullable(),
  recentPaceS: z
    .number()
    .positive()
    .nullable()
    .describe("Median of the last three green laps."),
  pit: pitStatusSchema,
};

/**
 * Other drivers go by label ("#" + car number). A display name is sent
 * only where session info says the driver consents. No member ids.
 */
const rivalSchema = withDriverConsent({
  ...standingShape,
  carNumber: z.string().min(1),
  label: z.string().min(1),
  gapToPlayerS: z
    .number()
    .nullable()
    .describe(
      "Timing-loop gap, read like gapToClassLeaderS. Positive when the rival is ahead of the player, negative behind.",
    ),
  lapsAheadOfPlayer: count.nullable(),
  lapsBehindPlayer: count.nullable(),
  gapTrend: z
    .strictObject({
      trend: z.enum(["closing", "opening", "stable"]),
      rateSPerLap: z
        .number()
        .describe(
          "Slope of |gap to the player|, seconds per lap. Negative is closing.",
        ),
    })
    .describe(
      "Trend of |gap to the player| over the rival's last laps. Closing means the cars are getting closer, whether the rival is ahead or behind. Samples start over when the rival and the player swap places.",
    ),
});

const maneuverSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    targetCarIdx: carIdx.describe(
      "The car directly ahead in the player's class.",
    ),
    laps: position.describe("Laps the second car stays out: k."),
    gainS: z.number(),
    intervalS: z.number(),
    deficitAfterS: z
      .number()
      .describe(
        "intervalS minus gainS. Negative means the player comes out ahead.",
      ),
    viable: z
      .boolean()
      .describe(
        "gainS > intervalS + marginS, by more than the gain's own uncertainty.",
      ),
    smallestViableLaps: position.nullable(),
    sameLap: z.boolean(),
    outLapPenaltyS: z
      .number()
      .nonnegative()
      .describe("0 when no out-lap loss is included in gainS."),
    marginS: z.number().nonnegative(),
    assumptions: z.array(
      z.enum([
        "equal_pit_loss",
        "linear_degradation",
        "out_lap_penalty_input",
        "no_traffic",
        "inferred_lap_count",
        "not_same_lap",
      ]),
    ),
  }),
  z.strictObject({
    status: z.literal("insufficient_data"),
    reason: z.enum([
      "player_not_classified",
      "no_car_ahead",
      "no_gap",
      "no_degradation_model",
      "no_pace",
      "stint_unknown",
      "not_racing",
      "caution",
      "in_pits",
      "too_few_laps_left",
      "session_type_unknown",
      "distance_unknown",
    ]),
    targetCarIdx: carIdx.nullable(),
  }),
]);

/**
 * Opponent analysis (EVA-19), computed on the server by `rivalReport` in
 * `@pitcrew/core`. Optional so older recordings and fixtures stay valid.
 */
const rivalsSchema = z
  .discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("insufficient_data"),
      reason: z.enum(["no_session_info", "player_class_unknown"]),
    }),
    z.strictObject({
      status: z.literal("ok"),
      playerClass: z.string().min(1),
      player: z
        .strictObject(standingShape)
        .nullable()
        .describe("Null while the player's car is not classified."),
      rivals: z.array(rivalSchema).max(64),
      pitLoss: z
        .strictObject({
          valueS: z.number(),
          source: z.enum(["observed", "override"]),
          stops: count,
        })
        .nullable(),
      degradation: z
        .strictObject({
          sPerLap: z.number(),
          laps: position,
        })
        .nullable(),
      undercut: maneuverSchema,
      overcut: maneuverSchema,
    }),
  ])
  .optional();

/**
 * Fuel is the first playable recommendation. Tire and pit-window blocks stay
 * null until those engines exist. Values are SI.
 */
export const strategyPayloadSchema = z.strictObject({
  generatedAt: z.iso.datetime(),
  fuel: fuelSchema,
  tires: z
    .strictObject({
      changeRecommended: z.boolean(),
      lapsOnTires: z.number().int().nonnegative(),
    })
    .nullable(),
  pitWindow: z
    .strictObject({
      earliestLap: z.number().int().positive(),
      latestLap: z.number().int().positive(),
      status: z.enum(["early", "optimal", "late", "critical"]),
    })
    .nullable(),
  rivals: rivalsSchema,
});

export const strategyMessageSchema = withEnvelope(
  "strategy.recommendation",
  strategyPayloadSchema,
);

export type StrategyPayload = z.infer<typeof strategyPayloadSchema>;
export type StrategyMessage = z.infer<typeof strategyMessageSchema>;
