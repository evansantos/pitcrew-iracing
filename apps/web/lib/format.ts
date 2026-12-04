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
