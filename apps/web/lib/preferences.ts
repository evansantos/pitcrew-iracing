import { isUnitSystem, type UnitSystem } from "@pitcrew/core";
import { cookies } from "next/headers";
import { UNITS_COOKIE } from "./units-cookie";

export { UNITS_COOKIE };

export async function readUnitSystem(): Promise<UnitSystem> {
  const jar = await cookies();
  const value = jar.get(UNITS_COOKIE)?.value;
  if (value !== undefined && isUnitSystem(value)) {
    return value;
  }
  return "metric";
}
