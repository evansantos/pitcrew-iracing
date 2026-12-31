import type { UnitSystem } from "@pitcrew/core";

const US_GALLON_IN_LITERS = 3.785411784;
const METERS_PER_SECOND_TO_KMH = 3.6;
const METERS_PER_SECOND_TO_MPH = 2.2369362920544;
const KPA_TO_PSI = 0.14503773773;

/** Keeps 73.00000000001 L from reading as 73.1, in units of the last digit. */
const FLOAT_NOISE = 1e-6;

export interface DisplayQuantity {
  value: number;
  unit: string;
}

/** Display units. Inputs are SI: liters, m/s, °C, kPa. */
export function displayFuel(
  liters: number,
  units: UnitSystem,
): DisplayQuantity {
  if (units === "imperial") {
    return { value: liters / US_GALLON_IN_LITERS, unit: "gal" };
  }
  return { value: liters, unit: "L" };
}

/**
 * Fuel cut to the decimals a card shows: 0.1 L or 0.01 gal. "up" is for fuel
 * the car still needs, so the number on screen is never less than the plan.
 * "down" is for fuel it will have, so that is never more.
 */
export function roundedFuel(
  liters: number,
  units: UnitSystem,
  direction: "up" | "down" | "nearest",
): DisplayQuantity & { step: number } {
  const { value, unit } = displayFuel(liters, units);
  const perUnit = units === "imperial" ? 100 : 10;
  const steps =
    direction === "up"
      ? Math.max(0, Math.ceil(value * perUnit - FLOAT_NOISE))
      : direction === "down"
        ? Math.floor(value * perUnit + FLOAT_NOISE)
        : Math.round(value * perUnit);
  return { value: steps / perUnit, unit, step: 1 / perUnit };
}

/** Laps of fuel to one decimal, never more than the fuel lasts. */
export function roundedLapsOfFuel(laps: number): number {
  return Math.floor(laps * 10 + FLOAT_NOISE) / 10;
}

export function displaySpeed(
  metersPerSecond: number,
  units: UnitSystem,
): DisplayQuantity {
  if (units === "imperial") {
    return { value: metersPerSecond * METERS_PER_SECOND_TO_MPH, unit: "mph" };
  }
  return { value: metersPerSecond * METERS_PER_SECOND_TO_KMH, unit: "km/h" };
}

export function displayTemperature(
  celsius: number,
  units: UnitSystem,
): DisplayQuantity {
  if (units === "imperial") {
    return { value: (celsius * 9) / 5 + 32, unit: "°F" };
  }
  return { value: celsius, unit: "°C" };
}

export function displayPressure(
  kilopascals: number,
  units: UnitSystem,
): DisplayQuantity {
  if (units === "imperial") {
    return { value: kilopascals * KPA_TO_PSI, unit: "psi" };
  }
  return { value: kilopascals, unit: "kPa" };
}
