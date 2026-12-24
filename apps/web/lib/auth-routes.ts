import { type AppLocale, isAppLocale } from "@pitcrew/core";

export const DEFAULT_LOCALE: AppLocale = "en";

/** Pages under these paths need a signed-in user. */
const PROTECTED_SECTIONS = ["sessions", "relay"] as const;

/** The locale a path starts with, or the default when it starts with none. */
export function localeOfPath(pathname: string): AppLocale {
  const first = pathname.split("/")[1] ?? "";
  return isAppLocale(first) ? first : DEFAULT_LOCALE;
}

export function signInPath(locale: AppLocale): string {
  return `/${locale}/sign-in`;
}

export function signUpPath(locale: AppLocale): string {
  return `/${locale}/sign-up`;
}

/** `/sessions`, `/en/sessions/…` and `/pt-BR/sessions` are protected; `/sessionsx` is not. */
export function isProtectedPath(pathname: string): boolean {
  const segments = pathname.split("/").filter((part) => part.length > 0);
  const section = isAppLocale(segments[0] ?? "") ? segments[1] : segments[0];
  return (PROTECTED_SECTIONS as readonly string[]).includes(section ?? "");
}
