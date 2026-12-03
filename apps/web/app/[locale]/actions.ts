"use server";

import { isUnitSystem } from "@pitcrew/core";
import { cookies } from "next/headers";
import { UNITS_COOKIE } from "@/lib/preferences";

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

export async function setUnitSystem(formData: FormData): Promise<void> {
  const value = formData.get("units");
  if (typeof value !== "string" || !isUnitSystem(value)) {
    return;
  }

  const jar = await cookies();
  jar.set(UNITS_COOKIE, value, {
    path: "/",
    sameSite: "lax",
    maxAge: ONE_YEAR_SECONDS,
  });
}
