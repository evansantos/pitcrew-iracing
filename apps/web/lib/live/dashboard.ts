import { UNLIMITED_TIME_CUTOFF_S } from "@pitcrew/core";

/**
 * Pure display rules for the live dashboard. Components stay thin: they pick
 * a value from the store and hand it here.
 */

/**
 * The protocol does not carry the car's redline yet, so shift lights and the
 * RPM dial use this unless a caller passes one. It matches the old dashboard.
 */
export const DEFAULT_REDLINE_RPM = 9000;

/** Top of the speed dial, in display units. */
export const SPEED_DIAL_MAX = { metric: 300, imperial: 190 } as const;

/** 0 to 1 along a dial, clamped. */
export function dialFraction(value: number, max: number): number {
  if (!Number.isFinite(value) || max <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, value / max));
}

/** iRacing gears: -1 is reverse, 0 is neutral. */
export function gearLabel(gear: number): string {
  if (gear < 0) {
    return "R";
  }
  if (gear === 0) {
    return "N";
  }
  return String(gear);
}

export type ShiftTone = "normal" | "near" | "shift";

/** Matches the old gear border: yellow from 85% of redline, red from 95%. */
export function shiftTone(rpm: number, redlineRpm: number): ShiftTone {
  const fraction = dialFraction(rpm, redlineRpm);
  if (fraction >= 0.95) {
    return "shift";
  }
  if (fraction >= 0.85) {
    return "near";
  }
  return "normal";
}

export const SHIFT_LIGHT_COUNT = 12;
const SHIFT_LIGHTS_START = 0.7;

export type ShiftLightColor = "green" | "yellow" | "red" | "blue";

/** 4 green, 4 yellow, 2 red, 2 blue, left to right. */
export const SHIFT_LIGHT_COLORS: readonly ShiftLightColor[] = [
  "green",
  "green",
  "green",
  "green",
  "yellow",
  "yellow",
  "yellow",
  "yellow",
  "red",
  "red",
  "blue",
  "blue",
];

/**
 * How many shift lights are lit. They start at 70% of redline and are all lit
 * at redline, where the strip flashes.
 */
export function litShiftLights(rpm: number, redlineRpm: number): number {
  const fraction = dialFraction(rpm, redlineRpm);
  if (fraction < SHIFT_LIGHTS_START) {
    return 0;
  }
  const span = (fraction - SHIFT_LIGHTS_START) / (1 - SHIFT_LIGHTS_START);
  return Math.min(
    SHIFT_LIGHT_COUNT,
    Math.max(1, Math.ceil(span * SHIFT_LIGHT_COUNT)),
  );
}

export type DamageLevel = "ok" | "minor" | "moderate" | "severe" | "critical";

/** Same bands as the old dashboard. 0 is no damage, 1 is destroyed. */
export function damageLevel(value: number): DamageLevel {
  if (value < 0.1) {
    return "ok";
  }
  if (value < 0.25) {
    return "minor";
  }
  if (value < 0.5) {
    return "moderate";
  }
  if (value < 0.75) {
    return "severe";
  }
  return "critical";
}

/** The panel stays hidden until some corner reaches 10%. */
export const DAMAGE_VISIBLE_FROM = 0.1;

/** Last lap minus best lap, or null when either is missing. */
export function lapDelta(
  lastLapSeconds: number | null,
  bestLapSeconds: number | null,
): number | null {
  if (lastLapSeconds === null || bestLapSeconds === null) {
    return null;
  }
  return lastLapSeconds - bestLapSeconds;
}

/** A personal best is a last lap equal to the best, to the millisecond. */
export function isPersonalBest(
  lastLapSeconds: number | null,
  bestLapSeconds: number | null,
): boolean {
  if (lastLapSeconds === null || bestLapSeconds === null) {
    return false;
  }
  return (
    Math.round(lastLapSeconds * 1000) === Math.round(bestLapSeconds * 1000)
  );
}

export type Remaining =
  | { kind: "laps"; laps: number }
  | { kind: "time"; seconds: number }
  | { kind: "unknown" };

/**
 * What is left of the session, by the sim's own count. Laps come first, as a
 * lap race can carry a time cap too. The count can read zero while the last
 * lap is still being driven, so zero is not shown.
 */
export function sessionRemaining(
  session:
    | { timeRemainSeconds: number | null; lapsRemaining: number | null }
    | undefined,
): Remaining {
  const laps = session?.lapsRemaining ?? null;
  if (laps !== null) {
    return laps > 0 ? { kind: "laps", laps } : { kind: "unknown" };
  }
  const seconds = session?.timeRemainSeconds ?? null;
  // The sim gives a session without a time limit about a week.
  return seconds === null || seconds >= UNLIMITED_TIME_CUTOFF_S
    ? { kind: "unknown" }
    : { kind: "time", seconds: Math.floor(seconds) };
}

/** h:mm:ss or m:ss for a session clock. */
export function formatClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
