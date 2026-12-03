"use server";

import { isUnitSystem } from "@pitcrew/core";
import { cookies } from "next/headers";
import { UNITS_COOKIE, unitsCookieOptions } from "@/lib/units-cookie";

export async function setUnitSystem(formData: FormData): Promise<void> {
  const value = formData.get("units");
  if (typeof value !== "string" || !isUnitSystem(value)) {
    return;
  }

  const jar = await cookies();
  jar.set(UNITS_COOKIE, value, unitsCookieOptions(process.env.NODE_ENV));
}
