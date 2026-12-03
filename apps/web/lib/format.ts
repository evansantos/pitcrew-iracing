export function formatLapTime(seconds: number, locale: string): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error("lap time must be a finite number of seconds");
  }

  const minutes = Math.floor(seconds / 60);
  const remainder = seconds - minutes * 60;
  const secondsText = new Intl.NumberFormat(locale, {
    minimumIntegerDigits: 2,
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  }).format(remainder);

  return `${minutes}:${secondsText}`;
}
