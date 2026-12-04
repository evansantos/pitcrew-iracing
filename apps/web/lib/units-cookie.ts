export const UNITS_COOKIE = "pitcrew-units";

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

export function unitsCookieOptions(nodeEnv: string | undefined) {
  return {
    path: "/",
    sameSite: "lax" as const,
    maxAge: ONE_YEAR_SECONDS,
    secure: nodeEnv === "production",
  };
}
