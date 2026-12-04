export const APP_LOCALES = ["en", "pt-BR"] as const;
export type AppLocale = (typeof APP_LOCALES)[number];

export const UNIT_SYSTEMS = ["metric", "imperial"] as const;
export type UnitSystem = (typeof UNIT_SYSTEMS)[number];

/**
 * Stored with the user. `locale` is the UI and engineer language.
 * `units` is only a display preference. Telemetry in core and protocol stays SI.
 */
export interface UserPreferences {
  locale: AppLocale;
  units: UnitSystem;
}

/**
 * EVA-27 contract: AI replies and voice use this locale.
 */
export function engineerLanguage(preferences: UserPreferences): AppLocale {
  return preferences.locale;
}

export function isAppLocale(value: string): value is AppLocale {
  return (APP_LOCALES as readonly string[]).includes(value);
}

export function isUnitSystem(value: string): value is UnitSystem {
  return (UNIT_SYSTEMS as readonly string[]).includes(value);
}
