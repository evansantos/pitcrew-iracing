/**
 * Domain values in this package stay in SI.
 * Liters, meters per second, pascals, kelvin or degrees Celsius, and seconds.
 * Unit conversion happens only at display.
 */
export const CORE_UNIT_SYSTEM = "SI" as const;

export type {
  FuelAssumption,
  FuelInsufficient,
  FuelPerLapSample,
  FuelPlan,
  FuelStop,
  FuelStrategyInput,
  FuelStrategyResult,
  InsufficientReason,
  LapClock,
  RaceDistance,
} from "./fuel-strategy.js";
export {
  planFuel,
  playerLapsToFlag,
  timedRaceEndSeconds,
} from "./fuel-strategy.js";
export type {
  DroppedLap,
  DroppedLapReason,
  LapAnalysis,
  LapAnalysisOptions,
  LapAnalysisResult,
  LapDelta,
  LapInsufficientReason,
  LapPoint,
  LapSample,
  LapSectors,
  LapSplit,
  LapSplitOptions,
  LapSplitResult,
  LapsInsufficient,
  LapTrace,
  RecordedLap,
  SectorAnalysis,
  SectorAnalysisResult,
  SectorBest,
  SectorDelta,
  SectorSpec,
  SectorSplit,
} from "./lap-analysis.js";
export {
  analyzeLaps,
  analyzeSectors,
  bestLapIndex,
  compareSectors,
  DEFAULT_GRID_POINTS,
  DEFAULT_SECTOR_COUNT,
  distanceGrid,
  lapDelta,
  lapTrace,
  pointAtDistance,
  sectorBoundaries,
  sectorSplits,
  splitLaps,
} from "./lap-analysis.js";
export type {
  FuelUseRate,
  FuelUseRateOmittedReason,
  LapCompletedEvent,
  LapExclusionReason,
  LapsLeft,
  LapsLeftUnknownReason,
  LapTrackerOptions,
  LapTrackerState,
  PitEvent,
  RefuelEvent,
  StintEndCause,
  StintEndedEvent,
  StintStartCause,
  StintStartedEvent,
  TrackerEvent,
  TrackerFrame,
  TrackerStep,
} from "./lap-tracker.js";
export {
  CAUTION_FLAGS,
  CHECKERED_FLAG,
  DEFAULT_REFUEL_THRESHOLD_LITERS,
  FUEL_DENSITY_RANGE,
  fuelUseRate,
  initialTrackerState,
  LEADER_FLAG_GRACE_S,
  lapsLeft,
  median,
  noteDriverChange,
  playerLapTimeS,
  SESSION_STATE,
  stepTracker,
  stintFuelPerLap,
  TIRE_CHANGE_WEAR_JUMP,
  TRACK_SURFACE,
  trackLaps,
  UNLIMITED_TIME_CUTOFF_S,
  UNLIMITED_TIME_S,
} from "./lap-tracker.js";
export type { AppLocale, UnitSystem, UserPreferences } from "./preferences.js";
export {
  APP_LOCALES,
  engineerLanguage,
  isAppLocale,
  isUnitSystem,
  UNIT_SYSTEMS,
} from "./preferences.js";
export type {
  OpponentSlots,
  SnapshotOpponent,
  TireMeasurement,
  TireSample,
} from "./telemetry.js";
export {
  NOT_LAP_LIMITED,
  nextTireMeasurement,
  opponentsFromSlots,
  sessionLapsRemaining,
} from "./telemetry.js";
