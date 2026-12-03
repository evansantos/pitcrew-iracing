import type { UnitSystem } from "@pitcrew/core";

const US_GALLON_IN_LITERS = 3.785411784;
const METERS_PER_SECOND_TO_KMH = 3.6;
const METERS_PER_SECOND_TO_MPH = 2.2369362920544;
const KPA_TO_PSI = 0.14503773773;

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
