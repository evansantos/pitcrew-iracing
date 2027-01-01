/**
 * Lap, pit and stint tracker with a per-stint fuel median (EVA-17, C-02).
 *
 * Feed it the player's frames in order, one at a time with `stepTracker`, or
 * all at once with `trackLaps`. Each step returns a new state and the events
 * that frame produced; nothing is mutated. Units are liters, seconds and lap
 * distance as a fraction of the lap (0 to 1). `FuelUsePerHour` is kg/h and is
 * only turned into liters with a valid fuel density (`fuelUseRate`).
 *
 * How a lap is found: lap distance is unwrapped into continuous progress, as
 * in `lap-analysis.ts`. The line crossing time and the fuel level at the line
 * are interpolated between the samples on either side of it. The SDK `Lap`
 * counter only labels a lap.
 *
 * Fuel per lap: the median of green-lap fuel deltas in the current stint. A
 * stint starts at the first frame off pit road, at every pit exit, at a
 * fuel jump off pit road (a reset), and when a time gap hid a stop that
 * stall wear shows (a missed stop). Wear is a pit-stall reading and stays
 * frozen on track, so any change in matching channels across a gap is a
 * stop. A change of 0.02 or less, or a new set that reads identically to
 * the old one, cannot be seen here; that live-vs-stall check is for EVA-63.
 * If wear moves while the car stays on track and stays moved, later gap
 * changes are treated as live wear, not a missed stop. A transient
 * on-track reading that later returns to the baseline does not keep that
 * live-wear flag. The median keeps the last
 * stint's laps while the car is in the pits, so a fill can still be planned
 * there, and starts empty when the next stint starts. It needs no fuel
 * density. Planning uses the median of the last few green laps instead when
 * that is higher (`plannedFuelPerLap`).
 *
 * Written fresh. The legacy relay's `update_fuel_history` was read as
 * reference only; unlike it, a partial lap after pit exit never feeds the
 * median here.
 */

import type {
  FuelAssumption,
  FuelPerLapSample,
  RaceDistance,
} from "./fuel-strategy.js";
import {
  MIN_SAMPLE_LAPS,
  playerLapsToFlag,
  timedRaceEndSeconds,
} from "./fuel-strategy.js";
import { wrapChange } from "./lap-analysis.js";
import { sessionLapsRemaining } from "./telemetry.js";

/**
 * The fields of a frame this module reads. SDK names. A `relay.raw_frame`
 * payload fits as is. Optional fields are ones the relay does not send yet,
 * or that only some callers have; each one missing has a stated effect.
 */
export interface TrackerFrame {
  /** Seconds since session start. */
  SessionTime: number;
  /** SDK lap counter. Only used to label laps. */
  Lap: number;
  /** Lap distance, 0 to 1. */
  LapDistPct: number;
  /** Liters. */
  FuelLevel: number;
  /**
   * A change starts a new stint, breaks the lap in progress and clears all
   * per-session state (see `stepTracker`). Missing keeps the last known
   * session; it is not itself a change.
   */
  SessionNum?: number;
  /** irsdk_SessionState. Missing means only `SessionFlags` can show the flag. */
  SessionState?: number;
  /** irsdk_Flags bits. Missing means no caution or checkered check. */
  SessionFlags?: number;
  /**
   * Seconds left. Negative is read as the clock not started yet (-1 is
   * assumed; open until a real capture, EVA-63). At or above
   * `UNLIMITED_TIME_CUTOFF_S` the session has no time limit.
   */
  SessionTimeRemain?: number;
  /** Laps left. 32767 means the session is not lap-limited. */
  SessionLapsRemainEx?: number;
  /**
   * Player on pit road. Not in the relay frame yet: callers can leave it out
   * and set `playerCarIdx` so `CarIdxOnPitRoad` is read instead.
   */
  OnPitRoad?: boolean;
  CarIdxOnPitRoad?: readonly boolean[];
  /** True means on pit road. False says nothing about pit road. */
  PlayerCarInPitStall?: boolean;
  /**
   * irsdk_TrkLoc. Not in the relay frame yet; missing means no off-track
   * check. See `TRACK_SURFACE`.
   */
  PlayerTrackSurface?: number;
  /** Seconds. Present and above zero while the car is towed. */
  PlayerCarTowTime?: number;
  /** -1 is an empty car slot. */
  CarIdxLapDistPct?: readonly number[];
  /** 1 is the overall leader. 0 means not classified yet. */
  CarIdxPosition?: readonly number[];
  /**
   * Seconds. Used for the leader's lap time until one is measured here.
   * Ignored while that last lap is a pace lap, an out lap, or a caution lap.
   */
  CarIdxLastLapTime?: readonly number[];
  /**
   * Tread remaining, 0 to 1, 1 is new. Optional: a time gap with no wear
   * cannot show a tyre-only stop. Wear is measured in the pit stall and
   * held on track (`nextTireMeasurement`). Any change in matching channels
   * across a gap is a stop, unless wear already moved on track and stayed
   * moved. A change of 0.02 or less, or a new set that reads the same as
   * the old one, is undetectable (EVA-63).
   */
  LFwearL?: number;
  LFwearM?: number;
  LFwearR?: number;
  RFwearL?: number;
  RFwearM?: number;
  RFwearR?: number;
  LRwearL?: number;
  LRwearM?: number;
  LRwearR?: number;
  RRwearL?: number;
  RRwearM?: number;
  RRwearR?: number;
}

export interface LapTrackerOptions {
  /** `DriverInfo.DriverCarIdx`. Needed to read `CarIdxOnPitRoad`. */
  playerCarIdx?: number;
  /** A rise in fuel level above this many liters is a refuel. Defaults to 0.5. */
  refuelThresholdLiters?: number;
  /** A refuel ends once the level stops rising for this long. Defaults to 1 s. */
  refuelSettleS?: number;
  /** A longer step in `SessionTime`, or any step back, breaks the lap. Defaults to 1 s. */
  maxSampleGapS?: number;
  /** A bigger step in lap distance breaks the lap. Below 0.5. Defaults to 0.05. */
  maxDistanceStep?: number;
  /** Lap times kept for the median lap time, per car. Defaults to 5. */
  lapTimeWindow?: number;
}

/**
 * irsdk_TrkLoc values, from the iRacing SDK header. Assumed; to confirm
 * against a real capture.
 */
export const TRACK_SURFACE = {
  NOT_IN_WORLD: -1,
  OFF_TRACK: 0,
  IN_PIT_STALL: 1,
  APPROACHING_PITS: 2,
  ON_TRACK: 3,
} as const;

/**
 * irsdk_Flags bits that make a lap a caution lap, from the iRacing SDK
 * header. Assumed; to confirm against a real capture. Debris, blue and the
 * driver and start-light bits do not count.
 */
export const CAUTION_FLAGS = {
  YELLOW: 0x0008,
  RED: 0x0010,
  YELLOW_WAVING: 0x0100,
  ONE_LAP_TO_GREEN: 0x0200,
  CAUTION: 0x4000,
  CAUTION_WAVING: 0x8000,
} as const;

const CAUTION_MASK = Object.values(CAUTION_FLAGS).reduce((a, b) => a | b, 0);

/**
 * irsdk_checkered, the SessionFlags bit for the checkered flag, from the
 * iRacing SDK header. Assumed; to confirm against a real capture. It is
 * taken to show from the leader's finish onward.
 */
export const CHECKERED_FLAG = 0x0001;

/**
 * irsdk_SessionState values read here, from the iRacing SDK header. Assumed;
 * to confirm against a real capture. CHECKERED is the flag; COOL_DOWN comes
 * after it, once the session is over.
 */
export const SESSION_STATE = {
  RACING: 4,
  CHECKERED: 5,
  COOL_DOWN: 6,
} as const;

/**
 * `SessionTimeRemain` at or above this is not a real race clock. iRacing's
 * unlimited sentinel is 604800 s and counts down from there, so a cutoff of
 * one week lets the first minutes of an unlimited session look like a
 * 604700 s race. 172800 s is 48 hours, above any 24-hour race.
 */
export const UNLIMITED_TIME_CUTOFF_S = 172800;

/**
 * Seconds after a crossing during which a late checkered flag still counts.
 * A leading player past halfway is finished only when the flag arrives
 * inside this window. Under halfway, a late flag counts for as long as they
 * stay on the lap that started at that crossing.
 */
export const LEADER_FLAG_GRACE_S = 5;

/**
 * Green laps behind the recent fuel median. It shows harder driving after
 * three such laps, and two odd laps do not move it.
 */
export const RECENT_FUEL_LAPS = 5;

/**
 * IRSDK_UNLIMITED_TIME, the `SessionTimeRemain` value for a session with no
 * time limit, from the iRacing SDK header (604800 s, one week). Assumed; to
 * confirm against a real capture. The cutoff that actually decides is
 * `UNLIMITED_TIME_CUTOFF_S`, because the sentinel counts down.
 */
export const UNLIMITED_TIME_S = 604800;

export const DEFAULT_REFUEL_THRESHOLD_LITERS = 0.5;

/**
 * Change in a matching tyre-wear channel that counts as a stall visit after
 * a time gap. Wear is frozen on track, so a drop or a rise larger than this
 * is a stop the tracker did not see. A change of 0.02 or less is ignored,
 * including float noise around that threshold. A new set that reads
 * identically is not detected (EVA-63).
 */
export const TIRE_CHANGE_WEAR_JUMP = 0.02;

/**
 * Fuel density limits for `DriverCarFuelKgPerLtr`, kg per liter. Road fuels
 * sit around 0.72 to 0.85; outside this range the value is treated as bad.
 */
export const FUEL_DENSITY_RANGE = { min: 0.6, max: 1 } as const;

export type LapExclusionReason =
  /** On pit road at some point in the lap. */
  | "pit"
  /** Entered pit road during the lap. */
  | "in_lap"
  /** Left pit road during the lap, or the lap started on pit road. */
  | "out_lap"
  /** Pit road status unknown for some sample: no `OnPitRoad`, no `CarIdxOnPitRoad` slot. */
  | "pit_unknown"
  /** A caution bit from `CAUTION_FLAGS` was set at some point. */
  | "caution"
  /** `PlayerTrackSurface` was `OFF_TRACK` at some point. */
  | "off_track"
  /** Fuel level rose by more than the refuel threshold. */
  | "refuel"
  /** The fuel level did not go down over the lap. */
  | "no_fuel_used"
  // The rest mean the lap is incomplete: no measured start.
  /** The first frame came mid-lap. */
  | "joined_mid_lap"
  /** `SessionTime` jumped or went back. */
  | "time_gap"
  /** Lap distance jumped (reset, tow, teleport). */
  | "position_jump"
  /** `PlayerCarTowTime` above zero. */
  | "tow"
  /** `PlayerTrackSurface` was `NOT_IN_WORLD`. */
  | "not_in_world"
  /** A frame had a non-finite or out-of-range field. */
  | "invalid_frame"
  /** `SessionNum` changed. */
  | "session_change"
  /** Session info named another driver; the lap in progress is not theirs. */
  | "driver_change"
  /**
   * `SessionState` was below racing (4) at some point: warmup, parade or
   * formation. Those laps do not feed the green-lap median.
   */
  | "not_racing";

export type StintStartCause =
  | "session_start"
  | "pit_exit"
  | "refuel"
  | "missed_stop"
  | "driver_change";
export type StintEndCause =
  | "pit_entry"
  | "refuel"
  | "session_change"
  | "missed_stop"
  | "driver_change";

export interface LapCompletedEvent {
  type: "lap_completed";
  /** SDK `Lap` value during the lap. */
  lap: number;
  /** Stint the lap finished in. Null when it finished in the pits. */
  stint: number | null;
  /** `SessionTime` at the finish crossing, interpolated. */
  sessionTimeS: number;
  /** Line to line. Null when the lap has no measured start. */
  lapTimeS: number | null;
  /** Fuel at the start line minus fuel at the finish line. Null without a start. */
  fuelUsedLiters: number | null;
  classification: "green" | "excluded";
  /** Empty for a green lap. In the order first seen. */
  reasons: LapExclusionReason[];
}

export interface PitEvent {
  type: "pit_entry" | "pit_exit";
  sessionTimeS: number;
  lap: number;
}

export interface StintStartedEvent {
  type: "stint_started";
  stint: number;
  cause: StintStartCause;
  sessionTimeS: number;
  lap: number;
}

export interface StintEndedEvent {
  type: "stint_ended";
  stint: number;
  cause: StintEndCause;
  sessionTimeS: number;
  lap: number;
  greenLaps: number;
  /** The stint's median. Null when it had no green lap. */
  fuelPerLap: FuelPerLapSample | null;
}

export interface RefuelEvent {
  type: "refuel";
  /** Lowest level before the rise. */
  fromLiters: number;
  /** Highest level reached. */
  toLiters: number;
  startSessionTimeS: number;
  endSessionTimeS: number;
  /** False for a jump off pit road, such as a reset. */
  onPitRoad: boolean;
}

export type TrackerEvent =
  | LapCompletedEvent
  | PitEvent
  | StintStartedEvent
  | StintEndedEvent
  | RefuelEvent;

interface ResolvedOptions {
  playerCarIdx: number | null;
  refuelThresholdLiters: number;
  refuelSettleS: number;
  maxSampleGapS: number;
  maxDistanceStep: number;
  lapTimeWindow: number;
}

interface ProgressPoint {
  progress: number;
  timeS: number;
  fuel: number;
}

interface LapInProgress {
  startTimeS: number | null;
  startFuel: number | null;
  reasons: readonly LapExclusionReason[];
  /** SDK `Lap` at the first sample past half distance. */
  label: number | null;
  lastLap: number;
}

interface CarClock {
  /** Last accepted lap distance. A -1 sample leaves the previous clock in place. */
  lastDist: number | null;
  lastTimeS: number;
  lastCrossS: number | null;
  lapTimes: readonly number[];
  /** True when the lap in progress has been on pit road. */
  startedOnPit: boolean;
  /** True when the last completed lap included pit road. */
  lastLapOnPit: boolean;
  /** True when the lap in progress has been under a caution flag. */
  startedOnCaution: boolean;
  /** True when the last completed lap was under a caution flag. */
  lastLapOnCaution: boolean;
}

interface RefuelEpisode {
  fromLiters: number;
  peakLiters: number;
  startTimeS: number;
  peakTimeS: number;
  onPitRoad: boolean;
}

interface StintLap {
  liters: number;
  lap: number;
}

/**
 * The leader started a new lap, so the session's lap count dropped, and the
 * player has not crossed the line since.
 */
interface OwedLap {
  leaderCarIdx: number;
  /** `SessionLapsRemainEx` when this was last seen to hold. */
  sessionLaps: number;
}

/** Set while the checkered flag shows. */
interface CheckeredState {
  /** True once the player has taken the flag: nothing left to drive. */
  finished: boolean;
  /**
   * True once the leader has crossed under the flag. A flag bit that shows
   * before that crossing does not end anyone's race.
   */
  leaderTaken: boolean;
}

export interface LapTrackerState {
  readonly options: ResolvedOptions;
  /**
   * Last valid frame's `SessionTime` and distance. Null before the first
   * valid frame. Invalid frames keep the previous value so a gap that
   * starts or ends on a bad frame is still a time gap.
   */
  readonly last: {
    timeS: number;
    dist: number;
    lap: number;
  } | null;
  /**
   * `SessionNum` of the last valid frame. Kept through a bad frame, so a
   * session change right after one is still seen.
   */
  readonly sessionNum: number | null;
  readonly started: boolean;
  readonly wraps: number;
  readonly base: number;
  readonly best: ProgressPoint | null;
  readonly lap: LapInProgress;
  /**
   * Last known pit road status. A frame with no pit status keeps it, so one
   * unknown frame cannot hide a pit entry or exit. Null until one is known,
   * and after a session change with no status.
   */
  readonly onPitRoad: boolean | null;
  /** Current stint. Null while in the pits. */
  readonly stint: number | null;
  readonly stintCount: number;
  /** Green laps of the latest stint. Kept through a pit stop. */
  readonly stintLaps: readonly StintLap[];
  /**
   * Green laps of the last earlier stint that had any, by the same driver
   * in this session.
   */
  readonly lastStintLaps: readonly StintLap[];
  /** True when another driver took over in the pits after `stintLaps`. */
  readonly stintLapsByOtherDriver: boolean;
  readonly greenLapTimes: readonly number[];
  /** Live `FuelLevel`, liters. Null before the first frame. */
  readonly fuelLiters: number | null;
  readonly fuelMin: { liters: number; timeS: number } | null;
  readonly refuel: RefuelEpisode | null;
  readonly cars: readonly (CarClock | null)[];
  /**
   * True once this session has shown `SessionState` below racing, including
   * on an invalid player frame. Until the leader has a measured racing lap,
   * `CarIdxLastLapTime` may still be the pace lap.
   */
  readonly sawNonRacing: boolean;
  /**
   * `SessionNum` that `sawNonRacing` belongs to. An invalid frame can
   * observe formation for a new session before the first valid frame of
   * that session arrives; the later session-change reset keeps the flag
   * unless this and the new `SessionNum` are both known and differ.
   */
  readonly sawNonRacingSessionNum: number | null;
  /** Null while no checkered flag shows. */
  readonly checkered: CheckeredState | null;
  /**
   * Last checkered state from a frame that showed the flag. Kept when the
   * flag bit drops, for any number of samples, so a returning flag does
   * not late-finish an inherited P1, and so `lapsLeft` can still plan the
   * lap in progress when that drop arrives with `SessionLapsRemainEx` 0.
   * A saved `leaderTaken: true` stays set across the drop so a later
   * frame can still suppress the late finish. Live `checkered.leaderTaken`
   * is recomputed, matching v2, so a non-leader crossing is not credited
   * from the saved bit. A saved `finished: true` is not fed back into the
   * returning flag: that flag is first sight for finishing, the same as
   * v2. Cleared on a session change.
   */
  readonly lastCheckered: CheckeredState | null;
  /** Lap count of the last valid frame. Null when not lap-limited. */
  readonly sessionLaps: number | null;
  /** Null when `SessionLapsRemainEx` covers the player's lap in progress. */
  readonly owedLap: OwedLap | null;
  /**
   * Last valid tread remaining per channel. A channel missing on a later
   * frame keeps its previous reading. Null until one channel is known, and
   * after a session change with no wear.
   */
  readonly tireWear: TireWearSample | null;
  /**
   * True after `noteDriverChange` until the next frame. A wear change or a
   * fuel jump on that frame is the same stop, not a second stint.
   */
  readonly driverSwapPending: boolean;
  /**
   * Wear at the first on-track sample of this run. Frozen stall wear stays
   * here; live wear drifts away from it.
   */
  readonly tireWearOnTrack: TireWearSample | null;
  /**
   * True while on-track wear is away from the first on-track sample by
   * more than `TIRE_CHANGE_WEAR_JUMP`. A later gap wear change is then
   * live wear, not a missed stop. Cleared when wear returns to that
   * baseline, so one transient reading does not disable tyre-only gap
   * stops for the rest of the stint.
   */
  readonly wearLiveOnTrack: boolean;
  /**
   * True after a time-gap reconnect that sent no wear channels. The first
   * later frame that does send wear is treated as the gap's wear sample,
   * so a tyre change hidden behind that reconnect still starts
   * `missed_stop`. The wait ends on that first wear sample. It has no
   * time or lap limit: a capture has not set one, and wear can return
   * more than a lap later (EVA-63).
   */
  readonly wearPendingAfterGap: boolean;
  /**
   * True when a new stint already started after a no-wear gap reconnect
   * and before wear returned. Later no-wear gaps in that same unresolved
   * window keep the flag. The delayed wear sample then only rebaselines;
   * it does not start a second stint. Distinct tyre-only stops inside one
   * unresolved multi-gap window stay ambiguous (EVA-63).
   */
  readonly stintStartedWhileWearPending: boolean;
}

/** Valid wear channels from one frame. Missing keys were not sent. */
export type TireWearSample = {
  readonly [K in (typeof TIRE_WEAR_KEYS)[number]]?: number;
};

export interface TrackerStep {
  state: LapTrackerState;
  events: TrackerEvent[];
}

const EPSILON = 1e-9;

function resolveOptions(options: LapTrackerOptions): ResolvedOptions {
  const resolved: ResolvedOptions = {
    playerCarIdx: options.playerCarIdx ?? null,
    refuelThresholdLiters:
      options.refuelThresholdLiters ?? DEFAULT_REFUEL_THRESHOLD_LITERS,
    refuelSettleS: options.refuelSettleS ?? 1,
    maxSampleGapS: options.maxSampleGapS ?? 1,
    maxDistanceStep: options.maxDistanceStep ?? 0.05,
    lapTimeWindow: options.lapTimeWindow ?? 5,
  };
  const valid =
    (resolved.playerCarIdx === null ||
      (Number.isInteger(resolved.playerCarIdx) &&
        resolved.playerCarIdx >= 0)) &&
    Number.isFinite(resolved.refuelThresholdLiters) &&
    resolved.refuelThresholdLiters > 0 &&
    Number.isFinite(resolved.refuelSettleS) &&
    resolved.refuelSettleS >= 0 &&
    Number.isFinite(resolved.maxSampleGapS) &&
    resolved.maxSampleGapS > 0 &&
    Number.isFinite(resolved.maxDistanceStep) &&
    resolved.maxDistanceStep > 0 &&
    resolved.maxDistanceStep < 0.5 &&
    Number.isInteger(resolved.lapTimeWindow) &&
    resolved.lapTimeWindow >= 1;
  if (!valid) {
    throw new Error("Invalid lap tracker options");
  }
  return resolved;
}

/** Throws on invalid options, so a misconfigured caller fails at setup. */
export function initialTrackerState(
  options: LapTrackerOptions = {},
): LapTrackerState {
  return {
    options: resolveOptions(options),
    last: null,
    sessionNum: null,
    started: false,
    wraps: 0,
    base: 0,
    best: null,
    lap: {
      startTimeS: null,
      startFuel: null,
      reasons: [],
      label: null,
      lastLap: 0,
    },
    onPitRoad: null,
    stint: null,
    stintCount: 0,
    stintLaps: [],
    lastStintLaps: [],
    stintLapsByOtherDriver: false,
    greenLapTimes: [],
    fuelLiters: null,
    fuelMin: null,
    refuel: null,
    cars: [],
    sawNonRacing: false,
    sawNonRacingSessionNum: null,
    checkered: null,
    lastCheckered: null,
    sessionLaps: null,
    owedLap: null,
    tireWear: null,
    driverSwapPending: false,
    tireWearOnTrack: null,
    wearLiveOnTrack: false,
    wearPendingAfterGap: false,
    stintStartedWhileWearPending: false,
  };
}

/** Middle value; the mean of the two middle values for an even count. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) {
    return upper;
  }
  return ((sorted[mid - 1] ?? upper) + upper) / 2;
}

function lerp(a: number, b: number, f: number): number {
  return a + f * (b - a);
}

function pushWindow(
  values: readonly number[],
  value: number,
  size: number,
): number[] {
  const next = [...values, value];
  return next.length > size ? next.slice(next.length - size) : next;
}

function withReason(
  lap: LapInProgress,
  reason: LapExclusionReason,
): LapInProgress {
  return lap.reasons.includes(reason)
    ? lap
    : { ...lap, reasons: [...lap.reasons, reason] };
}

function isValidFrame(frame: TrackerFrame): boolean {
  return (
    Number.isFinite(frame.SessionTime) &&
    frame.SessionTime >= 0 &&
    Number.isFinite(frame.Lap) &&
    Number.isFinite(frame.LapDistPct) &&
    frame.LapDistPct >= 0 &&
    frame.LapDistPct <= 1 &&
    Number.isFinite(frame.FuelLevel) &&
    frame.FuelLevel >= 0
  );
}

const TIRE_WEAR_KEYS = [
  "LFwearL",
  "LFwearM",
  "LFwearR",
  "RFwearL",
  "RFwearM",
  "RFwearR",
  "LRwearL",
  "LRwearM",
  "LRwearR",
  "RRwearL",
  "RRwearM",
  "RRwearR",
] as const;

function validWear(value: number | undefined): value is number {
  return (
    value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1
  );
}

/** Valid wear channels on the frame, or null when none is sent. */
function readTireWear(frame: TrackerFrame): TireWearSample | null {
  const sample: { -readonly [K in keyof TireWearSample]?: number } = {};
  let any = false;
  for (const key of TIRE_WEAR_KEYS) {
    const value = frame[key];
    if (!validWear(value)) {
      continue;
    }
    sample[key] = value;
    any = true;
  }
  return any ? sample : null;
}

/**
 * Keep previous channels that this frame omitted, and overwrite the ones
 * it sent. A missing worn channel must not look like a new set.
 */
function mergeTireWear(
  previous: TireWearSample | null,
  next: TireWearSample | null,
): TireWearSample | null {
  if (next === null) {
    return previous;
  }
  if (previous === null) {
    return next;
  }
  return { ...previous, ...next };
}

/**
 * True when at least one channel is valid on both samples and any such
 * channel moved by more than `TIRE_CHANGE_WEAR_JUMP`. Wear is a stall
 * reading, so a drop counts as well as a rise.
 */
function tireWearChanged(
  previous: TireWearSample | null,
  next: TireWearSample | null,
): boolean {
  if (previous === null || next === null) {
    return false;
  }
  for (const key of TIRE_WEAR_KEYS) {
    const before = previous[key];
    const after = next[key];
    if (!validWear(before) || !validWear(after)) {
      continue;
    }
    if (Math.abs(after - before) > TIRE_CHANGE_WEAR_JUMP + EPSILON) {
      return true;
    }
  }
  return false;
}

function pitStatus(
  frame: TrackerFrame,
  options: ResolvedOptions,
): boolean | null {
  if (
    frame.PlayerCarInPitStall === true ||
    frame.PlayerTrackSurface === TRACK_SURFACE.IN_PIT_STALL
  ) {
    return true;
  }
  if (frame.OnPitRoad !== undefined) {
    return frame.OnPitRoad;
  }
  if (options.playerCarIdx !== null && frame.CarIdxOnPitRoad !== undefined) {
    return frame.CarIdxOnPitRoad[options.playerCarIdx] ?? null;
  }
  return null;
}

function cautionShows(frame: TrackerFrame): boolean {
  return (
    frame.SessionFlags !== undefined &&
    (frame.SessionFlags & CAUTION_MASK) !== 0
  );
}

function checkeredShows(frame: TrackerFrame): boolean {
  return (
    (frame.SessionFlags !== undefined &&
      (frame.SessionFlags & CHECKERED_FLAG) !== 0) ||
    frame.SessionState === SESSION_STATE.CHECKERED ||
    frame.SessionState === SESSION_STATE.COOL_DOWN
  );
}

function validLapDist(dist: number): boolean {
  return Number.isFinite(dist) && dist >= 0 && dist <= 1;
}

/**
 * True when a same-time sample moved this car farther than
 * `maxDistanceStep`. Wrap-aware, so a small step across S/F is not a jump.
 */
function sameTimeDistanceJump(
  previous: CarClock | null,
  dist: number,
  timeS: number,
  timeWentBack: boolean,
  belowRacing: boolean,
  maxDistanceStep: number,
): boolean {
  return (
    previous !== null &&
    timeS === previous.lastTimeS &&
    !timeWentBack &&
    !belowRacing &&
    previous.lastDist !== null &&
    validLapDist(dist) &&
    Math.abs(dist + wrapChange(previous.lastDist, dist) - previous.lastDist) >
      maxDistanceStep
  );
}

/**
 * `nextCheckered` reads clocks before `updateCars`. A dt-0 jump must drop
 * that car's last crossing first, or the flag can treat the stale
 * `lastCrossS` as a finish. Small same-time wraps keep the crossing.
 */
function carsForCheckered(
  cars: readonly (CarClock | null)[],
  frame: TrackerFrame,
  options: ResolvedOptions,
  previousTimeS: number | null,
): readonly (CarClock | null)[] {
  const dists = frame.CarIdxLapDistPct;
  if (dists === undefined) {
    return cars;
  }
  const timeWentBack =
    previousTimeS !== null && frame.SessionTime < previousTimeS;
  const belowRacing =
    frame.SessionState !== undefined &&
    frame.SessionState < SESSION_STATE.RACING;
  return cars.map((clock, carIdx) => {
    const dist = dists[carIdx];
    if (
      clock === null ||
      dist === undefined ||
      !validLapDist(dist) ||
      !sameTimeDistanceJump(
        clock,
        dist,
        frame.SessionTime,
        timeWentBack,
        belowRacing,
        options.maxDistanceStep,
      )
    ) {
      return clock;
    }
    return { ...clock, lastCrossS: null };
  });
}

/**
 * Wrap the car clock accepts: 0 for forward progress on the same lap, 1 for
 * a line crossing. Null when the sample is out of range, late, backward, or
 * farther than `maxDistanceStep`. `updateCars` keeps a dt 0 clock when
 * the distance step is within `maxDistanceStep`; a larger dt 0 jump
 * falls through here and is rejected because `dt <= 0`. `carCrossed`
 * still asks, and a dt 0 wrap is not a crossing.
 */
function acceptedWrap(
  previous: CarClock,
  dist: number,
  timeS: number,
  options: ResolvedOptions,
): 0 | 1 | null {
  if (previous.lastDist === null || !validLapDist(dist)) {
    return null;
  }
  const dt = timeS - previous.lastTimeS;
  if (dt <= 0 || dt > options.maxSampleGapS) {
    return null;
  }
  const wrap = wrapChange(previous.lastDist, dist);
  const step = dist + wrap - previous.lastDist;
  if (wrap === -1 || Math.abs(step) > options.maxDistanceStep) {
    return null;
  }
  return wrap === 1 ? 1 : 0;
}

/** True when this car's lap distance wrapped forward since the last frame. */
function carCrossed(
  cars: readonly (CarClock | null)[],
  frame: TrackerFrame,
  options: ResolvedOptions,
  carIdx: number,
): boolean {
  const previous = cars[carIdx];
  const dist = frame.CarIdxLapDistPct?.[carIdx];
  if (previous === null || previous === undefined || dist === undefined) {
    return false;
  }
  return acceptedWrap(previous, dist, frame.SessionTime, options) === 1;
}

function playerLeads(frame: TrackerFrame, options: ResolvedOptions): boolean {
  return (
    options.playerCarIdx !== null &&
    frame.CarIdxPosition?.[options.playerCarIdx] === 1
  );
}

function leaderCrossedRecently(
  cars: readonly (CarClock | null)[],
  frame: TrackerFrame,
  leader: number,
): boolean {
  const crossedAt = cars[leader]?.lastCrossS;
  if (crossedAt === null || crossedAt === undefined) {
    return false;
  }
  const age = frame.SessionTime - crossedAt;
  return age >= 0 && age <= LEADER_FLAG_GRACE_S;
}

/**
 * The leader has taken the flag when they cross the line, including a
 * crossing a few seconds before the flag bit shows. The player's own
 * crossing counts when they lead, even if `CarIdxLapDistPct` is missing.
 * A flag bit while the leader is still short of the line does not count.
 * With no prior sample, a leader already past the line has taken it.
 */
function leaderTookFlag(
  cars: readonly (CarClock | null)[],
  frame: TrackerFrame,
  options: ResolvedOptions,
  crossed: boolean,
): boolean {
  if (playerLeads(frame, options)) {
    const player = options.playerCarIdx;
    const crossedAt =
      player === null ? null : (cars[player]?.lastCrossS ?? null);
    if (crossed || crossedAt !== null) {
      return true;
    }
  }
  const leader = frame.CarIdxPosition?.indexOf(1) ?? -1;
  // No leader distance to watch: the flag itself is the leader's finish,
  // which is the reading used before this check.
  if (leader < 0 || frame.CarIdxLapDistPct?.[leader] === undefined) {
    return true;
  }
  if (carCrossed(cars, frame, options, leader)) {
    return true;
  }
  if (leaderCrossedRecently(cars, frame, leader)) {
    return true;
  }
  const clock = cars[leader];
  const dist = frame.CarIdxLapDistPct[leader];
  // A crossing we saw, even if the flag bit is later than the grace: the
  // leader is still on the lap that started at that crossing. The sample
  // must still follow the previous one, so a return from -1 after a gap
  // does not count.
  if (
    clock !== null &&
    clock !== undefined &&
    clock.lastCrossS !== null &&
    dist !== undefined &&
    validLapDist(dist) &&
    dist < 0.5 &&
    acceptedWrap(clock, dist, frame.SessionTime, options) !== null
  ) {
    return true;
  }
  // Tracking started with the flag already showing. We never saw this car,
  // so the flag itself is the finish. A slot that went to -1 is not that
  // case: the clock stays, but the car was seen.
  return clock === null || clock === undefined;
}

/**
 * The flag starts at the leader's finish. The player has taken it once they
 * cross the line after the leader has taken it. A crossing in the same frame
 * the leader takes it, by a car that does not lead, is not counted, so one
 * more lap is planned than may be needed, never one less. The same extra lap
 * is planned when the car crosses after the leader finishes and before a
 * late flag bit: that matches the earlier tracker, and a capture has not
 * shown which side of the bit the crossing fell on (EVA-63). A flag bit that
 * shows before the leader crosses does not finish a car that crosses in
 * that window. Cool-down means the session is over.
 */
function nextCheckered(
  previous: CheckeredState | null,
  frame: TrackerFrame,
  options: ResolvedOptions,
  cars: readonly (CarClock | null)[],
  crossed: boolean,
  gapReconnect: boolean,
  suppressLateFinish: boolean,
): CheckeredState | null {
  if (!checkeredShows(frame)) {
    return null;
  }
  if (frame.SessionState === SESSION_STATE.COOL_DOWN) {
    return { finished: true, leaderTaken: true };
  }
  const leaderTaken =
    previous?.leaderTaken === true ||
    leaderTookFlag(cars, frame, options, crossed);
  const leads = playerLeads(frame, options);
  const player = options.playerCarIdx;
  const playerClock = player === null ? null : cars[player];
  const playerCrossedRecently =
    player !== null && leaderCrossedRecently(cars, frame, player);
  // `isValidFrame` already requires `LapDistPct` in 0 to 1, so a -1 sample
  // never reaches this check.
  const playerPastLine =
    playerClock?.lastCrossS !== null &&
    playerClock?.lastCrossS !== undefined &&
    frame.LapDistPct < 0.5;
  const firstSightPastLine =
    (playerClock === null || playerClock === undefined) &&
    frame.LapDistPct < 0.5;
  // Leading counts only when this car crossed. Inheriting P1 after the
  // leader has already taken the flag does not end the player's race.
  // A late flag still finishes a leader who is past the line on the lap
  // that crossing started, and only on the frame the flag is first taken.
  // After a flag drop of any length, `suppressLateFinish` keeps that late
  // path from firing on the returning flag, so an inherited P1 under
  // halfway is not marked done. Finish itself is recomputed: a saved
  // `finished: true` is not carried across the drop. The same hold also
  // un-finishes a P1 who late-finished under halfway before the drop:
  // the returning flag is first sight, the late path is suppressed, and
  // the plan keeps 1 lap until the next crossing. That extra lap is
  // intended. The returning flag never reuses a saved finish, because
  // other finishes, such as tracking that started under the flag, save
  // the same finished state, and one more lap is the safe plan.
  // A recent crossing is held to the same rule: a car that crossed just
  // before the leader took the flag and then inherits P1 still has that lap
  // to drive.
  const lateLeaderFinish =
    !suppressLateFinish &&
    previous?.leaderTaken !== true &&
    (playerCrossedRecently || playerPastLine || firstSightPastLine);
  const playerCrossed = crossed;
  // After a gap the car clocks are still the ones from before the gap, so
  // lateLeaderFinish cannot prove a finish. A credited gap crossing
  // (`playerCrossed`) still can. Skipping the late
  // paths can only add a lap, including a P1 tow that reconnects on track
  // under halfway. A non-leader whose flag is first seen after the gap
  // stays unfinished until the next crossing: order during the gap is
  // unknown, and one more lap is the safe plan.
  const finished =
    previous?.finished === true ||
    (leads &&
      leaderTaken &&
      (playerCrossed || (!gapReconnect && lateLeaderFinish))) ||
    (previous?.leaderTaken === true && playerCrossed);
  return { finished, leaderTaken };
}

/** A distance of exactly 1 is the line, the start of the next lap. */
function lapFraction(dist: number): number {
  return dist >= 1 ? 0 : dist;
}

function sessionLapsOf(frame: TrackerFrame): number | null {
  const raw = frame.SessionLapsRemainEx;
  return raw !== undefined && Number.isInteger(raw) && raw >= 0
    ? sessionLapsRemaining(raw)
    : null;
}

/**
 * `SessionLapsRemainEx` is read as following the leader, so it drops when the
 * leader starts a lap. Until the player crosses too, their lap in progress is
 * one the count no longer has. The race ends for the player at their first
 * crossing after the leader's finish, so this is one lap for a lapped player
 * as well, never one per lap down.
 *
 * It shows as a leader who crossed after the player and is less far round
 * the lap. Both are asked for: a car that has just been passed, or that has
 * passed a leader whose position has not updated yet, is on the same lap.
 * Without both crossings, as after a gap, the distances decide. With the
 * leader's slot empty, the drop itself does.
 *
 * When another car, or the player, becomes the leader, the lap stays owed
 * until the player crosses or the count goes back up: the old leader may
 * have taken the count with it.
 */
function nextOwedLap(
  previous: OwedLap | null,
  previousLaps: number | null,
  frame: TrackerFrame,
  options: ResolvedOptions,
  cars: readonly (CarClock | null)[],
  playerStartedLap: boolean,
  playerLapStartS: number | null,
): OwedLap | null {
  const sessionLaps = sessionLapsOf(frame);
  if (sessionLaps === null || options.playerCarIdx === null) {
    return null;
  }
  const held =
    previous === null || playerStartedLap || sessionLaps > previous.sessionLaps
      ? null
      : previous;
  const leaderCarIdx = frame.CarIdxPosition?.indexOf(1) ?? -1;
  if (leaderCarIdx < 0 || leaderCarIdx === options.playerCarIdx) {
    return held;
  }
  const leaderDist = frame.CarIdxLapDistPct?.[leaderCarIdx];
  if (leaderDist === undefined || !validLapDist(leaderDist)) {
    return previousLaps !== null && sessionLaps < previousLaps
      ? { leaderCarIdx, sessionLaps }
      : held;
  }
  const leaderCrossS = cars[leaderCarIdx]?.lastCrossS ?? null;
  const leaderCrossedLast =
    leaderCrossS === null ||
    playerLapStartS === null ||
    leaderCrossS > playerLapStartS;
  if (
    leaderCrossedLast &&
    lapFraction(frame.LapDistPct) > lapFraction(leaderDist)
  ) {
    return { leaderCarIdx, sessionLaps };
  }
  return held?.leaderCarIdx === leaderCarIdx ? null : held;
}

function stintSample(laps: readonly StintLap[]): FuelPerLapSample | null {
  const liters = median(laps.map((lap) => lap.liters));
  const last = laps[laps.length - 1];
  if (liters === null || last === undefined) {
    return null;
  }
  return { liters, laps: laps.length, lastSampleLap: last.lap };
}

function carOnPitRoad(
  frame: TrackerFrame,
  options: ResolvedOptions,
  carIdx: number,
): boolean {
  const flagged = frame.CarIdxOnPitRoad?.[carIdx];
  if (flagged !== undefined) {
    return flagged;
  }
  if (options.playerCarIdx === carIdx) {
    return pitStatus(frame, options) === true;
  }
  return false;
}

/** Mark in-progress car laps as caution without moving a clock. */
function markCarsOnCaution(
  cars: readonly (CarClock | null)[],
): readonly (CarClock | null)[] {
  return cars.map((clock) =>
    clock === null || clock.startedOnCaution
      ? clock
      : { ...clock, startedOnCaution: true },
  );
}

/**
 * Keep a clock's timing on a same-time sample, and latch caution or pit
 * seen on that sample. Distance and lastCrossS stay put.
 */
function latchSameTimeClock(
  previous: CarClock,
  onPit: boolean,
  onCaution: boolean,
): CarClock {
  const startedOnPit = previous.startedOnPit || onPit;
  const startedOnCaution = previous.startedOnCaution || onCaution;
  if (
    startedOnPit === previous.startedOnPit &&
    startedOnCaution === previous.startedOnCaution
  ) {
    return previous;
  }
  return { ...previous, startedOnPit, startedOnCaution };
}

function updateCars(
  cars: readonly (CarClock | null)[],
  frame: TrackerFrame,
  options: ResolvedOptions,
  previousTimeS: number | null,
): readonly (CarClock | null)[] {
  const dists = frame.CarIdxLapDistPct;
  const onCaution = cautionShows(frame);
  const time = frame.SessionTime;
  // A global step back is a time gap even when a stale car clock still
  // sits on this timestamp after -1 samples. v2 reset that clock.
  const timeWentBack = previousTimeS !== null && time < previousTimeS;
  if (dists === undefined) {
    // markCarsOnCaution never moves a timestamp or a crossing, so a
    // same-time sample with no distances still latches caution.
    return onCaution ? markCarsOnCaution(cars) : cars;
  }
  return dists.map((dist, carIdx): CarClock | null => {
    const previous = cars[carIdx] ?? null;
    const lapTimes = previous?.lapTimes ?? [];
    const onPit = carOnPitRoad(frame, options, carIdx);
    const belowRacing =
      frame.SessionState !== undefined &&
      frame.SessionState < SESSION_STATE.RACING;
    // Same SessionTime as the last accepted sample, and the session clock
    // did not step back. Keep lastDist, lastTimeS, lastCrossS and lapTimes
    // so the next real frame still sees the crossing, unless the lap
    // distance jumped past maxDistanceStep (a teleport or tow). That jump
    // falls through so lastCrossS cannot survive into a later checkered
    // frame. Latch caution and pit from this sample: those bits can
    // change while SessionTime stays put. An identical repeat is a no-op.
    // Below racing still falls through and drops the lap start, matching
    // v2. Wrap-aware step: a small move across S/F is not a jump.
    const jumped =
      validLapDist(dist) &&
      sameTimeDistanceJump(
        previous,
        dist,
        time,
        timeWentBack,
        belowRacing,
        options.maxDistanceStep,
      );
    if (
      previous !== null &&
      time === previous.lastTimeS &&
      !timeWentBack &&
      !belowRacing &&
      !jumped
    ) {
      return latchSameTimeClock(previous, onPit, onCaution);
    }
    if (!validLapDist(dist)) {
      // Ignore the sample. Clearing the clock would lose a finish the flag
      // has not caught up with yet. A caution bit still belongs to the lap
      // in progress, even though this sample cannot move the clock.
      if (previous !== null && onCaution && !previous.startedOnCaution) {
        return { ...previous, startedOnCaution: true };
      }
      return previous;
    }
    const fresh: CarClock = {
      lastDist: dist,
      lastTimeS: time,
      lastCrossS: null,
      lapTimes,
      startedOnPit: onPit,
      lastLapOnPit: previous?.lastLapOnPit ?? false,
      startedOnCaution: onCaution,
      lastLapOnCaution: previous?.lastLapOnCaution ?? false,
    };
    // Below racing, do not carry a lap start. Green can arrive before the
    // line, and the next crossing would otherwise record the whole pace lap.
    if (belowRacing) {
      return fresh;
    }
    if (previous === null || previous.lastDist === null) {
      return fresh;
    }
    const wrap = acceptedWrap(previous, dist, time, options);
    if (wrap === null) {
      // A gap or jump drops the lap start, but the out lap or caution lap
      // still in progress must stay marked. Otherwise the next crossing
      // treats a 120 s out lap or a slow caution lap as a racing lap, and
      // LastLapTime from that lap is used.
      return {
        ...fresh,
        startedOnPit: previous.startedOnPit || onPit,
        startedOnCaution: previous.startedOnCaution || onCaution,
      };
    }
    if (wrap === 0) {
      return {
        ...previous,
        lastDist: dist,
        lastTimeS: time,
        startedOnPit: previous.startedOnPit || onPit,
        startedOnCaution: previous.startedOnCaution || onCaution,
      };
    }
    const crossS = lerp(
      previous.lastTimeS,
      time,
      (1 - previous.lastDist) / (dist + 1 - previous.lastDist),
    );
    const outLap = previous.startedOnPit || onPit;
    const cautionLap = previous.startedOnCaution || onCaution;
    return {
      lastDist: dist,
      lastTimeS: time,
      lastCrossS: crossS,
      lapTimes:
        previous.lastCrossS === null || outLap || cautionLap
          ? lapTimes
          : pushWindow(
              lapTimes,
              crossS - previous.lastCrossS,
              options.lapTimeWindow,
            ),
      startedOnPit: onPit,
      lastLapOnPit: outLap,
      startedOnCaution: onCaution,
      lastLapOnCaution: cautionLap,
    };
  });
}

/**
 * True only when both session tags are present and name different sessions.
 * A missing `SessionNum` is unknown, not a change: `null !== 2` must not
 * drop a formation observation or start a new session.
 */
function sessionTagsDiffer(left: number | null, right: number | null): boolean {
  return left !== null && right !== null && left !== right;
}

/**
 * One frame in, a new state and that frame's events out. Never mutates `state`.
 *
 * A `SessionNum` change (practice to qualifying to race) ends the stint and
 * clears everything measured in the old session: the fuel median, the refuel
 * low, the player's lap times, every car's clock, the checkered flag and the
 * retained checkered plan. A missing `SessionNum` keeps the last known
 * session. Options stay, and stint numbers keep counting up so events stay
 * unique.
 */
export function stepTracker(
  state: LapTrackerState,
  frame: TrackerFrame,
): TrackerStep {
  const { options } = state;
  const events: TrackerEvent[] = [];

  if (!isValidFrame(frame)) {
    // Keep `last` and `sessionNum` so a gap that starts or ends on a bad
    // frame is still a time gap on the next valid one, and so a session
    // change on that valid frame still clears the old session. The old
    // session's tracking clock must not move.
    // SessionState below racing still counts: if every formation frame is
    // invalid (LapDistPct -1), sawNonRacing would otherwise stay false and
    // the pace-lap LastLapTime would be used after green.
    // Invalid frames do not move sessionNum. Only the next valid frame of a
    // new session resolves a pending formation observation, keeping it
    // unless its tag and that frame's SessionNum are both known and differ.
    // If the next valid frame returns to the previous session, an
    // observation from intervening invalid frames can stay. That is
    // conservative for fuel.
    // SessionNum is optional on TrackerFrame. When it is missing, tag a
    // formation observation with the session already recorded so it cannot
    // move onto the last valid frame's session. If nothing is pending, use
    // the last valid session, or null before the first valid frame.
    let sawNonRacing = state.sawNonRacing;
    let sawNonRacingSessionNum = state.sawNonRacingSessionNum;
    if (
      frame.SessionState !== undefined &&
      frame.SessionState < SESSION_STATE.RACING
    ) {
      sawNonRacing = true;
      sawNonRacingSessionNum =
        frame.SessionNum ?? state.sawNonRacingSessionNum ?? state.sessionNum;
    }
    return {
      state: {
        ...state,
        best: null,
        sawNonRacing,
        sawNonRacingSessionNum,
        cars: cautionShows(frame) ? markCarsOnCaution(state.cars) : state.cars,
        lap: {
          ...withReason(state.lap, "invalid_frame"),
          startTimeS: null,
          startFuel: null,
        },
      },
      events,
    };
  }

  const time = frame.SessionTime;
  const dist = frame.LapDistPct;
  const fuel = frame.FuelLevel;
  // Keep the last known session when this frame omits SessionNum, matching
  // rivals. Direct TrackerFrame callers can mix tagged and untagged frames.
  const frameSessionNum = frame.SessionNum ?? null;
  const sessionNum = frameSessionNum ?? state.sessionNum;

  let lap = state.lap;
  let wraps = state.wraps;
  let base = state.base;
  let best = state.best;
  let stint = state.stint;
  let stintCount = state.stintCount;
  let stintLaps = state.stintLaps;
  let lastStintLaps = state.lastStintLaps;
  let stintLapsByOtherDriver = state.stintLapsByOtherDriver;
  let greenLapTimes = state.greenLapTimes;
  let fuelMin = state.fuelMin;
  let refuel = state.refuel;
  let cars = state.cars;
  let sawNonRacing = state.sawNonRacing;
  let sawNonRacingSessionNum = state.sawNonRacingSessionNum;
  // Invalid frames never set `started`, so the first valid frame is not a
  // session_change even when SessionNum moved. Drop a formation observation
  // only before start, and only when its tag and this frame's SessionNum
  // are both known and differ. Compare against the frame, not the
  // preserved session: an omitted SessionNum is not session 1 just because
  // the last valid frame was. After start, a later valid frame keeps the
  // observation, including when an invalid frame retagged it and the next
  // valid frame returns to the previous session. That is conservative for
  // fuel.
  if (
    !state.started &&
    sawNonRacing &&
    sessionTagsDiffer(sawNonRacingSessionNum, frameSessionNum)
  ) {
    sawNonRacing = false;
    sawNonRacingSessionNum = null;
  } else if (
    sawNonRacing &&
    sawNonRacingSessionNum === null &&
    frameSessionNum !== null
  ) {
    sawNonRacingSessionNum = frameSessionNum;
  }
  let checkered = state.checkered;
  let lastCheckered = state.lastCheckered;
  let tireWear = state.tireWear;
  let driverSwapPending = state.driverSwapPending;
  let tireWearOnTrack = state.tireWearOnTrack;
  let wearLiveOnTrack = state.wearLiveOnTrack;
  let wearPendingAfterGap = state.wearPendingAfterGap;
  let stintStartedWhileWearPending = state.stintStartedWhileWearPending;
  let crossed = false;
  const wear = readTireWear(frame);

  const endStint = (cause: StintEndCause, lapNumber: number): void => {
    if (stint === null) {
      return;
    }
    events.push({
      type: "stint_ended",
      stint,
      cause,
      sessionTimeS: time,
      lap: lapNumber,
      greenLaps: stintLaps.length,
      fuelPerLap: stintSample(stintLaps),
    });
    stint = null;
  };
  const startStint = (cause: StintStartCause): void => {
    stintCount += 1;
    stint = stintCount;
    if (stintLaps.length > 0) {
      lastStintLaps = stintLapsByOtherDriver ? [] : stintLaps;
    }
    stintLapsByOtherDriver = false;
    stintLaps = [];
    events.push({
      type: "stint_started",
      stint,
      cause,
      sessionTimeS: time,
      lap: frame.Lap,
    });
  };

  // 1. Break, restart or carry on along the lap.
  const last = state.last;
  let breakReason: LapExclusionReason | null = null;
  const previousSessionNum =
    state.sessionNum ??
    (state.sawNonRacing ? state.sawNonRacingSessionNum : null);
  // A missing SessionNum is not a new session. Compare the frame tag, not
  // the preserved last valid session, so an omitted SessionNum cannot look
  // like a change away from a pending formation tag.
  if (state.started && sessionTagsDiffer(frameSessionNum, previousSessionNum)) {
    breakReason = "session_change";
  } else if (last !== null) {
    const dt = time - last.timeS;
    const step = dist + wrapChange(last.dist, dist) - last.dist;
    if (dt < 0 || dt > options.maxSampleGapS) {
      breakReason = "time_gap";
    } else if (Math.abs(step) > options.maxDistanceStep) {
      breakReason = "position_jump";
    }
  }

  if (last === null || breakReason !== null) {
    if (!state.started) {
      lap = withReason(lap, "joined_mid_lap");
    } else if (breakReason !== null) {
      lap = withReason(lap, breakReason);
    }
    lap = { ...lap, startTimeS: null, startFuel: null };
    wraps = 0;
    base = 0;
    best = { progress: dist, timeS: time, fuel };
    if (breakReason === "session_change") {
      endStint("session_change", last?.lap ?? state.lap.lastLap);
      lap = { ...lap, label: null };
      stintLaps = [];
      lastStintLaps = [];
      stintLapsByOtherDriver = false;
      greenLapTimes = [];
      fuelMin = null;
      refuel = null;
      cars = [];
      // Keep a formation observation already recorded for this SessionNum
      // on invalid frames. An observation from the old session is dropped.
      // Compare against the frame tag, not the preserved last valid
      // session. A null tag is kept: it is not a different session.
      sawNonRacing =
        state.sawNonRacing &&
        !sessionTagsDiffer(state.sawNonRacingSessionNum, frameSessionNum);
      sawNonRacingSessionNum = sawNonRacing
        ? (frameSessionNum ?? state.sawNonRacingSessionNum)
        : null;
      checkered = null;
      lastCheckered = null;
      tireWear = null;
      driverSwapPending = false;
      tireWearOnTrack = null;
      wearLiveOnTrack = false;
      wearPendingAfterGap = false;
      stintStartedWhileWearPending = false;
    } else if (
      breakReason === "time_gap" &&
      last !== null &&
      time > last.timeS &&
      frame.Lap > last.lap &&
      pitStatus(frame, options) === false &&
      !(frame.PlayerCarTowTime !== undefined && frame.PlayerCarTowTime > 0)
    ) {
      // A wrap in lap distance across a gap is not enough: a tow, a
      // teleport, or a clock that stepped back can look the same. Count
      // the finish only when the clock moved forward and Lap advanced.
      // A reconnect on pit road or in the stall is not a line crossing:
      // Lap can advance on a tow, and crediting it would finish a car
      // that still has the lap to run. A real crossing made during a gap
      // that ends on pit road is also not credited: that is intended, and
      // skipping it can only add a lap.
      // Unknown pit status is not proof of a crossing either. A tow that
      // advances Lap with onPit missing stays unfinished, which can only
      // add a lap. Whether a real tow bumps Lap is still for EVA-63.
      // A positive tow time is the same: do not credit the wrap.
      crossed = true;
    }
  } else {
    wraps += wrapChange(last.dist, dist);
    const progress = dist + wraps;
    if (best === null || progress > best.progress) {
      const line = base + 1;
      if (best !== null && progress >= line) {
        const f = (line - best.progress) / (progress - best.progress);
        const crossS = lerp(best.timeS, time, f);
        const crossFuel = lerp(best.fuel, fuel, f);
        const lapTimeS =
          lap.startTimeS === null ? null : crossS - lap.startTimeS;
        const fuelUsed =
          lap.startFuel === null ? null : lap.startFuel - crossFuel;
        if (
          fuelUsed !== null &&
          fuelUsed <= EPSILON &&
          !lap.reasons.includes("refuel")
        ) {
          lap = withReason(lap, "no_fuel_used");
        }
        const lapNumber = lap.label ?? lap.lastLap;
        const green = lap.reasons.length === 0;
        crossed = true;
        events.push({
          type: "lap_completed",
          lap: lapNumber,
          stint,
          sessionTimeS: crossS,
          lapTimeS,
          fuelUsedLiters: fuelUsed,
          classification: green ? "green" : "excluded",
          reasons: [...lap.reasons],
        });
        if (green && fuelUsed !== null && lapTimeS !== null) {
          stintLaps = [...stintLaps, { liters: fuelUsed, lap: lapNumber }];
          greenLapTimes = pushWindow(
            greenLapTimes,
            lapTimeS,
            options.lapTimeWindow,
          );
        }
        lap = {
          startTimeS: crossS,
          startFuel: crossFuel,
          reasons: [],
          label: null,
          lastLap: frame.Lap,
        };
        base = line;
      }
      best = { progress, timeS: time, fuel };
      if (lap.label === null && progress - base >= 0.5) {
        lap = { ...lap, label: frame.Lap };
      }
    }
  }
  lap = { ...lap, lastLap: frame.Lap };

  // 2. Pit road and stints.
  const onPit = pitStatus(frame, options);
  const wasOnPit = breakReason === "session_change" ? null : state.onPitRoad;
  const stintCountBeforePits = stintCount;
  if (!state.started || breakReason === "session_change") {
    if (onPit === true) {
      lap = withReason(lap, "out_lap");
    } else {
      startStint("session_start");
    }
  } else if (onPit === true && wasOnPit !== true) {
    events.push({ type: "pit_entry", sessionTimeS: time, lap: frame.Lap });
    lap = withReason(lap, "in_lap");
    endStint("pit_entry", frame.Lap);
  } else if (onPit === false && wasOnPit === true) {
    events.push({ type: "pit_exit", sessionTimeS: time, lap: frame.Lap });
    lap = withReason(lap, "out_lap");
    startStint("pit_exit");
  }
  if (onPit === true) {
    lap = withReason(lap, "pit");
  } else if (onPit === null) {
    lap = withReason(lap, "pit_unknown");
  }

  // 3. Flags, surface and tow.
  if (cautionShows(frame)) {
    lap = withReason(lap, "caution");
  }
  if (
    frame.SessionState !== undefined &&
    frame.SessionState < SESSION_STATE.RACING
  ) {
    lap = withReason(lap, "not_racing");
    sawNonRacing = true;
    // Prefer the frame tag, then the observation already recorded, then
    // the last valid session. Using the preserved session here would
    // retag a pending session-2 observation onto session 1 when this
    // valid formation frame omitted SessionNum.
    sawNonRacingSessionNum =
      frameSessionNum ?? sawNonRacingSessionNum ?? sessionNum;
  }
  if (frame.PlayerTrackSurface === TRACK_SURFACE.OFF_TRACK) {
    lap = withReason(lap, "off_track");
  } else if (frame.PlayerTrackSurface === TRACK_SURFACE.NOT_IN_WORLD) {
    lap = withReason(lap, "not_in_world");
  }
  if (frame.PlayerCarTowTime !== undefined && frame.PlayerCarTowTime > 0) {
    lap = withReason(lap, "tow");
  }

  // 4. Refuel: a rise above the lowest level since the last refuel.
  if (refuel === null) {
    if (fuelMin === null || fuel < fuelMin.liters) {
      fuelMin = { liters: fuel, timeS: time };
    } else if (fuel - fuelMin.liters > options.refuelThresholdLiters) {
      refuel = {
        fromLiters: fuelMin.liters,
        peakLiters: fuel,
        startTimeS: fuelMin.timeS,
        peakTimeS: time,
        onPitRoad: onPit === true,
      };
      lap = withReason(lap, "refuel");
      if (onPit !== true && stint !== null && !driverSwapPending) {
        endStint("refuel", frame.Lap);
        startStint("refuel");
      }
    }
  } else if (fuel > refuel.peakLiters + EPSILON) {
    refuel = { ...refuel, peakLiters: fuel, peakTimeS: time };
    lap = withReason(lap, "refuel");
  } else if (time - refuel.peakTimeS >= options.refuelSettleS) {
    events.push({
      type: "refuel",
      fromLiters: refuel.fromLiters,
      toLiters: refuel.peakLiters,
      startSessionTimeS: refuel.startTimeS,
      endSessionTimeS: refuel.peakTimeS,
      onPitRoad: refuel.onPitRoad,
    });
    refuel = null;
    fuelMin = { liters: fuel, timeS: time };
  }

  // A stop done entirely in a time gap: no pit edge, and fuel may be
  // unchanged. Wear is a stall reading, frozen on track, so any change in
  // matching channels is a visit to the stall. A fuel jump or a driver
  // swap already started a new stint; do not start a second. A new set
  // that reads identically, or a change of 0.02 or less, is undetectable
  // (EVA-63). Live wear that already moved on track and stayed moved is
  // not a stop. A reconnect with no wear channels defers this check to
  // the first later frame that sends wear. If a refuel, driver swap or
  // pit stop already started a new stint in that window, the delayed
  // wear sample only rebaselines. A later gap that then shows changed
  // wear is the same unresolved window: the tyres may have changed in
  // the first gap or the later one, so this does not start another
  // missed_stop (EVA-63).
  const gapWearSample =
    wear !== null && (breakReason === "time_gap" || wearPendingAfterGap);
  if (
    gapWearSample &&
    stint !== null &&
    onPit !== true &&
    stintCount === stintCountBeforePits &&
    !driverSwapPending &&
    !stintStartedWhileWearPending &&
    !wearLiveOnTrack &&
    tireWearChanged(tireWear, wear)
  ) {
    endStint("missed_stop", frame.Lap);
    startStint("missed_stop");
    tireWearOnTrack = null;
    wearLiveOnTrack = false;
  }
  tireWear = mergeTireWear(tireWear, wear);
  const stopAlreadyCounted =
    driverSwapPending || stintCount !== state.stintCount;
  if (wear !== null) {
    wearPendingAfterGap = false;
    stintStartedWhileWearPending = false;
  } else if (breakReason === "time_gap") {
    // A second no-wear gap before wear returns must keep a stop already
    // counted in this unresolved window. Overwriting the flag would let
    // the delayed wear sample start a second stint without new evidence.
    stintStartedWhileWearPending =
      (wearPendingAfterGap && stintStartedWhileWearPending) ||
      stopAlreadyCounted;
    wearPendingAfterGap = true;
  } else if (wearPendingAfterGap && stopAlreadyCounted) {
    stintStartedWhileWearPending = true;
  }
  // A known stop in this gap (refuel or driver swap) starts a new stint
  // and must rebaseline. Otherwise the next on-track frame compares fresh
  // wear with the pre-stop reading and wrongly marks wear as live.
  const knownStop = stopAlreadyCounted;
  driverSwapPending = false;
  if (onPit === true) {
    tireWearOnTrack = null;
    wearLiveOnTrack = false;
  } else if (knownStop) {
    tireWearOnTrack = tireWear;
    wearLiveOnTrack = false;
  } else if (gapWearSample && state.stintStartedWhileWearPending) {
    // Delayed wear after a stop that already started a stint: rebaseline
    // so the fresh reading is not treated as live wear.
    tireWearOnTrack = tireWear;
    wearLiveOnTrack = false;
  } else if (breakReason !== "time_gap" && !gapWearSample) {
    if (tireWearOnTrack === null) {
      tireWearOnTrack = tireWear;
    } else if (tireWearChanged(tireWearOnTrack, tireWear)) {
      wearLiveOnTrack = true;
    } else {
      // A transient reading that later matches the baseline is not live
      // wear. Keep tyre-only gap-stop detection for the rest of the stint.
      wearLiveOnTrack = false;
    }
  } else if (tireWearOnTrack === null) {
    tireWearOnTrack = tireWear;
  }

  // 5. Checkered flag.
  // A returning flag after a drop is first sight for finishing, matching
  // v2. Feeding `lastCheckered` back would carry `finished: true` and
  // could plan fewer laps than v2. The saved leader-taken bit only
  // suppresses the late first-sight finish. The hold lasts for any
  // number of dropped samples, not just one. The returning frame can
  // recompute `leaderTaken` false, so the saved bit keeps suppressing
  // the late finish on later frames too. Live `leaderTaken` stays
  // recomputed: feeding the saved bit into `checkered` would credit a
  // non-leader crossing that v2 does not. Suppress only when that saved
  // bit is true: a flag that showed before the leader took it must still
  // be able to late-finish a P1 under halfway when it returns.
  checkered = nextCheckered(
    checkered,
    frame,
    options,
    // Drop a jumped car's last crossing before the flag reads it.
    // `updateCars` runs after this call, so a dt-0 jump would otherwise
    // still look like a recent finish. A position jump is not a time gap.
    carsForCheckered(cars, frame, options, last?.timeS ?? null),
    crossed,
    // Any gap reconnect: do not finish from the clock before the gap.
    // Pit road, the stall, unknown pit status, and a tow are already
    // barred from crediting `crossed`. Skipping the late P1 paths can
    // only add a lap.
    breakReason === "time_gap",
    lastCheckered?.leaderTaken === true,
  );
  if (checkered !== null) {
    lastCheckered = {
      finished: checkered.finished,
      leaderTaken: checkered.leaderTaken || lastCheckered?.leaderTaken === true,
    };
  }

  // 6. The lap the session's count may no longer have.
  const newSession = breakReason === "session_change";
  const nextCars = updateCars(cars, frame, options, last?.timeS ?? null);
  const owedLap = nextOwedLap(
    newSession ? null : state.owedLap,
    newSession ? null : state.sessionLaps,
    frame,
    options,
    nextCars,
    crossed ||
      (breakReason !== null && last !== null && frame.Lap !== last.lap),
    lap.startTimeS,
  );

  return {
    state: {
      options,
      last: { timeS: time, dist, lap: frame.Lap },
      sessionNum,
      started: true,
      wraps,
      base,
      best,
      lap,
      onPitRoad: onPit ?? wasOnPit,
      stint,
      stintCount,
      stintLaps,
      lastStintLaps,
      stintLapsByOtherDriver,
      greenLapTimes,
      fuelLiters: fuel,
      fuelMin,
      refuel,
      cars: nextCars,
      sawNonRacing,
      sawNonRacingSessionNum,
      checkered,
      lastCheckered,
      sessionLaps: sessionLapsOf(frame),
      owedLap,
      tireWear,
      driverSwapPending,
      tireWearOnTrack,
      wearLiveOnTrack,
      wearPendingAfterGap,
      stintStartedWhileWearPending,
    },
    events,
  };
}

/** `stepTracker` over a whole recording, from a fresh state. */
export function trackLaps(
  frames: readonly TrackerFrame[],
  options: LapTrackerOptions = {},
): TrackerStep {
  let state = initialTrackerState(options);
  const events: TrackerEvent[] = [];
  for (const frame of frames) {
    const step = stepTracker(state, frame);
    state = step.state;
    events.push(...step.events);
  }
  return { state, events };
}

/**
 * Per-stint median of green-lap fuel deltas, the planner's `fuelPerLap`.
 * Null until the stint has a green lap. In the pits it is still the last
 * stint's median.
 */
export function stintFuelPerLap(
  state: LapTrackerState,
): FuelPerLapSample | null {
  return stintSample(state.stintLaps);
}

/**
 * The stint median, or the median of the last `RECENT_FUEL_LAPS` green laps
 * when that is higher. A driver who stops saving fuel burns more at once,
 * and the stint median takes half the stint to show it. Never the lower
 * one, and an odd lap or two does not move either median far.
 */
function plannedSample(laps: readonly StintLap[]): FuelPerLapSample | null {
  const stint = stintSample(laps);
  const recent = stintSample(laps.slice(-RECENT_FUEL_LAPS));
  if (stint === null || recent === null || recent.liters <= stint.liters) {
    return stint;
  }
  return { ...stint, liters: recent.liters, basis: "recent" };
}

/** Fuel per lap to plan the current stint on. Null like `stintFuelPerLap`. */
export function plannedFuelPerLap(
  state: LapTrackerState,
): FuelPerLapSample | null {
  return plannedSample(state.stintLaps);
}

/**
 * Fuel per lap to show when there is no plan: this stint's once it has
 * enough laps to plan on, until then the last stint's if there was one.
 */
export function knownFuelPerLap(
  state: LapTrackerState,
): { litersPerLap: number; source: "this_stint" | "last_stint" } | null {
  const now = plannedSample(state.stintLaps);
  const before = plannedSample(state.lastStintLaps);
  if (now !== null && (now.laps >= MIN_SAMPLE_LAPS || before === null)) {
    return { litersPerLap: now.liters, source: "this_stint" };
  }
  return before === null
    ? null
    : { litersPerLap: before.liters, source: "last_stint" };
}

/**
 * A driver swap the frames did not show as a pit stop. Starts a new stint
 * and clears the fuel median. The lap in progress is marked ineligible so
 * the old driver's partial lap cannot feed the new median. No-op before
 * the first frame. In the pits, pit exit already starts the next stint, so
 * this only keeps the old driver's laps from becoming its last stint.
 * Callers detect the swap; session info currently carries only the racer's
 * display name, and member ids are not on the wire.
 */
export function noteDriverChange(state: LapTrackerState): TrackerStep {
  if (!state.started) {
    return { state, events: [] };
  }
  if (state.stint === null) {
    return {
      state: { ...state, lastStintLaps: [], stintLapsByOtherDriver: true },
      events: [],
    };
  }
  const time = state.last?.timeS ?? 0;
  const lapNumber = state.last?.lap ?? state.lap.lastLap;
  const ended = state.stint;
  const stint = state.stintCount + 1;
  return {
    state: {
      ...state,
      stint,
      stintCount: stint,
      stintLaps: [],
      lastStintLaps: [],
      driverSwapPending: true,
      lap: {
        ...withReason(state.lap, "driver_change"),
        startTimeS: null,
        startFuel: null,
      },
    },
    events: [
      {
        type: "stint_ended",
        stint: ended,
        cause: "driver_change",
        sessionTimeS: time,
        lap: lapNumber,
        greenLaps: state.stintLaps.length,
        fuelPerLap: stintSample(state.stintLaps),
      },
      {
        type: "stint_started",
        stint,
        cause: "driver_change",
        sessionTimeS: time,
        lap: lapNumber,
      },
    ],
  };
}

/** Median of the player's last green lap times. Null before the first one. */
export function playerLapTimeS(state: LapTrackerState): number | null {
  return median(state.greenLapTimes);
}

export type FuelUseRateOmittedReason =
  | "no_density"
  | "invalid_density"
  | "no_fuel_use_rate"
  | "invalid_fuel_use_rate";

export type FuelUseRate =
  | {
      status: "ok";
      kgPerHour: number;
      densityKgPerLiter: number;
      litersPerHour: number;
      /** Liters per hour over one lap. Null without a lap time. */
      litersPerLap: number | null;
    }
  | { status: "omitted"; reason: FuelUseRateOmittedReason };

/**
 * `FuelUsePerHour` is kg/h. It becomes liters only with a valid
 * `DriverCarFuelKgPerLtr`; otherwise the rate is omitted. Nothing else
 * depends on it: the fuel plan works from liters only.
 */
export function fuelUseRate(
  fuelUsePerHourKg: number | null | undefined,
  densityKgPerLiter: number | null | undefined,
  lapTimeS: number | null = null,
): FuelUseRate {
  if (densityKgPerLiter === null || densityKgPerLiter === undefined) {
    return { status: "omitted", reason: "no_density" };
  }
  if (
    !(
      Number.isFinite(densityKgPerLiter) &&
      densityKgPerLiter >= FUEL_DENSITY_RANGE.min &&
      densityKgPerLiter <= FUEL_DENSITY_RANGE.max
    )
  ) {
    return { status: "omitted", reason: "invalid_density" };
  }
  if (fuelUsePerHourKg === null || fuelUsePerHourKg === undefined) {
    return { status: "omitted", reason: "no_fuel_use_rate" };
  }
  if (!(Number.isFinite(fuelUsePerHourKg) && fuelUsePerHourKg >= 0)) {
    return { status: "omitted", reason: "invalid_fuel_use_rate" };
  }
  const litersPerHour = fuelUsePerHourKg / densityKgPerLiter;
  return {
    status: "ok",
    kgPerHour: fuelUsePerHourKg,
    densityKgPerLiter,
    litersPerHour,
    litersPerLap:
      lapTimeS !== null && Number.isFinite(lapTimeS) && lapTimeS > 0
        ? (litersPerHour * lapTimeS) / 3600
        : null,
  };
}

export type LapsLeftUnknownReason =
  | "no_session_laps"
  | "invalid_session_laps"
  | "no_time_remaining"
  /**
   * `SessionTimeRemain` below zero. Taken to mean the clock has not started;
   * it could also show after zero. Open until a real capture (EVA-63).
   */
  | "clock_not_started"
  /** `SessionTimeRemain` at or above `UNLIMITED_TIME_CUTOFF_S` with no lap limit. */
  | "unlimited_time"
  | "no_positions"
  | "leader_unknown"
  | "leader_not_in_frame"
  | "unknown_leader_lap_time"
  | "unknown_player_lap_time";

/**
 * What `lapsRemaining` counts differs by kind, because the sources differ:
 *
 * - `checkered`: once the leader has taken the flag, laps left to complete,
 *   including the current one: 1, or 0 once they crossed under the flag.
 * - `timed`: the same, worked out here from the leader's clock and the
 *   player's lap time.
 * - `laps`: `SessionLapsRemainEx`, plus one in a race while the leader has
 *   started a lap the player has not (`nextOwedLap`). It is iRacing's
 *   count for the session, read as following the leader, not the player,
 *   and it is not confirmed on a capture whether it counts the lap in
 *   progress (EVA-63).
 *   `planFuel` reads it as counting the lap in progress (lap 10 of 40 is
 *   31). If it does not, the plan is short by one lap. If it follows the
 *   player instead, the added lap is one too many. Not changed here:
 *   either guess is a guess until the capture settles it.
 *
 * All three feed `distance` the same way, so `planFuel` sees one meaning.
 */
export type LapsLeft =
  | {
      status: "ok";
      /**
       * The checkered flag shows: only the lap in progress is left, or
       * nothing once the player has crossed the line under it. Lap-limited
       * and timed sessions alike.
       */
      kind: "checkered";
      /** 1 (the lap in progress), or 0 once finished. */
      lapsRemaining: number;
      finished: boolean;
      distance: RaceDistance;
    }
  | {
      status: "ok";
      kind: "laps";
      /**
       * `SessionLapsRemainEx`, the session's laps left, which follow the
       * leader, plus one while the player is still on the lap the leader
       * finished. Whether it counts the lap in progress is open (EVA-63);
       * see `LapsLeft`.
       */
      lapsRemaining: number;
      distance: RaceDistance;
      /** Set only when a lap was added. */
      assumptions?: FuelAssumption[];
    }
  | {
      status: "ok";
      kind: "timed";
      /**
       * Laps left to complete, including the current one.
       */
      lapsRemaining: number;
      secondsRemaining: number;
      /** Seconds until the leader takes the flag. */
      leaderFinishInS: number;
      leaderCarIdx: number;
      /** Null when `playerCarIdx` was not given. */
      leaderIsPlayer: boolean | null;
      leaderLapTimeS: number;
      /**
       * Measured here from line crossings, or the SDK's last lap until then.
       * A pace-lap, out-lap or caution-lap `CarIdxLastLapTime` is not used.
       */
      leaderLapTimeSource: "measured" | "sdk_last_lap";
      leaderLapFraction: number;
      playerLapTimeS: number;
      distance: RaceDistance;
      assumptions: FuelAssumption[];
    }
  | { status: "unknown"; reasons: LapsLeftUnknownReason[] };

export interface LapsLeftOptions {
  /**
   * False in practice, qualifying and warmup, where position 1 is the best
   * lap and not the car furthest ahead, so no lap is owed to it. Taken as a
   * race when left out.
   */
  isRace?: boolean | undefined;
}

/**
 * Laps left to complete, including the current one. Once the leader has
 * taken the checkered flag, that is the lap in progress, or none once the
 * player has crossed under it. A flag bit before the leader crosses does
 * not change the count, except that `SessionLapsRemainEx` 0 is never
 * passed through while the flag shows and the player is not finished:
 * that case plans one more lap. The clamp is wider than a P1 stall
 * reconnect: it also covers a P1 car on its final lap before its own
 * crossing, and an early flag while the leader is still short of the
 * line. It only adds a lap. `kind` becomes `checkered` in those windows;
 * `planFuel` reads `distance`. A flag drop of any length keeps the last
 * checkered plan for that RemainEx 0 frame, so the drop cannot pass 0
 * through either. A RemainEx above 0 still passes through during the
 * drop, which cannot shorten a race that still has laps left.
 * Otherwise lap-limited sessions use `SessionLapsRemainEx`, and one more
 * lap in a race from the leader's crossing until the player's. Timed sessions
 * (32767) follow the overall leader's clock: the race ends at the leader's
 * first crossing at or after zero. The leader is the car with
 * `CarIdxPosition` 1; when its data is not in the frame the result is
 * unknown, never the player as a stand-in. A P1 stall reconnect in a
 * timed session with no lap-time samples stays unknown until a real
 * capture (EVA-63); the RemainEx 0 clamp does not invent a lap count
 * there. Missing `SessionLapsRemainEx` on that reconnect stays
 * `no_session_laps`. A session with neither a lap nor
 * a time limit (`UNLIMITED_TIME_CUTOFF_S`) is unknown. A negative
 * `SessionTimeRemain` is read as the clock not started yet
 * (`clock_not_started`); what iRacing really sends before the start and
 * after zero is open until a real capture (EVA-63). Call with the same frame
 * just passed to `stepTracker`.
 */
export function lapsLeft(
  state: LapTrackerState,
  frame: TrackerFrame,
  options: LapsLeftOptions = {},
): LapsLeft {
  // A dropped flag bit clears `checkered` for that frame. The hold lasts
  // for any number of dropped samples. When iRacing also reports RemainEx
  // 0, keep planning from the last flag frame so the drop cannot turn one
  // lap left into zero. RemainEx above 0 still passes through, which
  // cannot plan fewer laps than the drop already would.
  const flagPlan =
    state.checkered ??
    (frame.SessionLapsRemainEx === 0 ? state.lastCheckered : null);
  if (flagPlan?.leaderTaken === true) {
    const lapsRemaining = flagPlan.finished ? 0 : 1;
    return {
      status: "ok",
      kind: "checkered",
      lapsRemaining,
      finished: flagPlan.finished,
      distance: { kind: "laps", lapsRemaining },
    };
  }
  const raw = frame.SessionLapsRemainEx;
  if (raw === undefined) {
    // A P1 stall reconnect with no RemainEx stays unknown. Guessing one
    // lap here would invent a count the capture has not confirmed
    // (EVA-63). The planner then reports insufficient data.
    return { status: "unknown", reasons: ["no_session_laps"] };
  }
  if (!(Number.isInteger(raw) && raw >= 0)) {
    return { status: "unknown", reasons: ["invalid_session_laps"] };
  }
  const laps = sessionLapsRemaining(raw);
  if (laps !== null) {
    // The flag is showing and the player has not finished, but the leader
    // has not taken it. That includes a P1 stall reconnect with no seen
    // crossing, a P1 car still short of its own final crossing, and an
    // early flag while the leader is short of the line. iRacing can
    // report SessionLapsRemainEx 0 in those windows. Passing 0 through
    // would under-fuel by up to a lap, so plan one more. A RemainEx
    // above 0 still passes through, which keeps an early flag from
    // shortening the race.
    if (flagPlan !== null && !flagPlan.finished && laps === 0) {
      return {
        status: "ok",
        kind: "checkered",
        lapsRemaining: 1,
        finished: false,
        distance: { kind: "laps", lapsRemaining: 1 },
      };
    }
    if (state.owedLap !== null && options.isRace !== false) {
      return {
        status: "ok",
        kind: "laps",
        lapsRemaining: laps + 1,
        distance: { kind: "laps", lapsRemaining: laps + 1 },
        assumptions: ["player_still_on_leaders_last_lap"],
      };
    }
    return {
      status: "ok",
      kind: "laps",
      lapsRemaining: laps,
      distance: { kind: "laps", lapsRemaining: laps },
    };
  }

  const secondsRemaining = frame.SessionTimeRemain;
  if (secondsRemaining === undefined || !Number.isFinite(secondsRemaining)) {
    return { status: "unknown", reasons: ["no_time_remaining"] };
  }
  if (secondsRemaining < 0) {
    return { status: "unknown", reasons: ["clock_not_started"] };
  }
  if (secondsRemaining >= UNLIMITED_TIME_CUTOFF_S) {
    return { status: "unknown", reasons: ["unlimited_time"] };
  }
  const positions = frame.CarIdxPosition;
  if (positions === undefined) {
    return { status: "unknown", reasons: ["no_positions"] };
  }
  const leaderCarIdx = positions.indexOf(1);
  if (leaderCarIdx < 0) {
    return { status: "unknown", reasons: ["leader_unknown"] };
  }
  const leaderDist = frame.CarIdxLapDistPct?.[leaderCarIdx];
  if (
    leaderDist === undefined ||
    !(Number.isFinite(leaderDist) && leaderDist >= 0 && leaderDist <= 1)
  ) {
    return { status: "unknown", reasons: ["leader_not_in_frame"] };
  }

  const reasons: LapsLeftUnknownReason[] = [];
  const leaderClock = state.cars[leaderCarIdx];
  const measured = median(leaderClock?.lapTimes ?? []);
  const sdkLast = frame.CarIdxLastLapTime?.[leaderCarIdx];
  // Before a measured racing lap, LastLapTime can still be the pace lap
  // (SessionState was below racing), an out lap (that lap included pit
  // road), or a caution lap. Using any of those stretches the estimate.
  const sdkLastIsPaceOrOut =
    measured === null &&
    (state.sawNonRacing ||
      leaderClock?.lastLapOnPit === true ||
      leaderClock?.lastLapOnCaution === true);
  let leaderLapTimeS: number | null = null;
  let leaderLapTimeSource: "measured" | "sdk_last_lap" = "measured";
  if (measured !== null && measured > 0) {
    leaderLapTimeS = measured;
  } else if (
    !sdkLastIsPaceOrOut &&
    sdkLast !== undefined &&
    Number.isFinite(sdkLast) &&
    sdkLast > 0
  ) {
    leaderLapTimeS = sdkLast;
    leaderLapTimeSource = "sdk_last_lap";
  } else {
    reasons.push("unknown_leader_lap_time");
  }
  const playerLap = playerLapTimeS(state);
  if (playerLap === null) {
    reasons.push("unknown_player_lap_time");
  }
  if (leaderLapTimeS === null || playerLap === null) {
    // A timed P1 stall reconnect with no lap-time samples lands here.
    // Keep that unknown until a real capture (EVA-63); do not invent a
    // lap count from the flag alone.
    return { status: "unknown", reasons };
  }

  const leaderLapFraction = leaderDist >= 1 ? 0 : leaderDist;
  const playerLapFraction = frame.LapDistPct >= 1 ? 0 : frame.LapDistPct;
  const leaderFinishInS = timedRaceEndSeconds(secondsRemaining, {
    lapTimeS: leaderLapTimeS,
    lapFraction: leaderLapFraction,
  });
  const lapsRemaining = playerLapsToFlag(leaderFinishInS, {
    lapTimeS: playerLap,
    lapFraction: playerLapFraction,
  });
  const playerCarIdx = state.options.playerCarIdx;
  return {
    status: "ok",
    kind: "timed",
    lapsRemaining,
    secondsRemaining,
    leaderFinishInS,
    leaderCarIdx,
    leaderIsPlayer:
      playerCarIdx === null ? null : playerCarIdx === leaderCarIdx,
    leaderLapTimeS,
    leaderLapTimeSource,
    leaderLapFraction,
    playerLapTimeS: playerLap,
    distance: {
      kind: "timed",
      secondsRemaining,
      leader: { lapTimeS: leaderLapTimeS, lapFraction: leaderLapFraction },
    },
    assumptions: [
      "timed_race_ends_at_leader_first_crossing_after_zero",
      "player_laps_follow_leader_finish",
    ],
  };
}
