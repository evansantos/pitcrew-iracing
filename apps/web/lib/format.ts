export function formatLapTime(seconds: number, locale: string): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error("lap time must be a finite number of seconds");
  }

  const totalMilliseconds = Math.round(seconds * 1000);
  const minutes = Math.floor(totalMilliseconds / 60_000);
  const remainderMilliseconds = totalMilliseconds - minutes * 60_000;
  const secondsText = new Intl.NumberFormat(locale, {
    minimumIntegerDigits: 2,
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  }).format(remainderMilliseconds / 1000);

  return `${minutes}:${secondsText}`;
}

/**
 * A sector time: seconds with milliseconds under a minute ("29.500"), and
 * like a lap time from a minute up ("1:02.250").
 */
export function formatSectorTime(seconds: number, locale: string): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error("sector time must be a finite number of seconds");
  }
  if (Math.round(seconds * 1000) >= 60_000) {
    return formatLapTime(seconds, locale);
  }
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  }).format(seconds);
}
