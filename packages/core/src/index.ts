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
