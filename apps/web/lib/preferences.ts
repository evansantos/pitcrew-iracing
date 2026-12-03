import { isUnitSystem, type UnitSystem } from "@pitcrew/core";
import { cookies } from "next/headers";

export const UNITS_COOKIE = "pitcrew-units";

export async function readUnitSystem(): Promise<UnitSystem> {
  const jar = await cookies();
  const value = jar.get(UNITS_COOKIE)?.value;
  if (value !== undefined && isUnitSystem(value)) {
    return value;
  }
  return "metric";
}
