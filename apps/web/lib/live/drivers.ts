/**
 * How another driver is labeled on glance and spectator views.
 *
 * A display name is shown only when that driver has given explicit consent.
 * Otherwise the label is position and car number, or "Driver N" when neither
 * is known. Member ids are not on the wire and are never shown.
 */
export interface OtherDriver {
  carIdx: number;
  carNumber: string;
  position?: number | null;
  consent: boolean;
  displayName: string | null;
}

export function otherDriverLabel(
  driver: OtherDriver,
  anonymous: (carIdx: number) => string,
): string {
  if (
    driver.consent &&
    driver.displayName !== null &&
    driver.displayName.length > 0
  ) {
    return driver.displayName;
  }
  const number = driver.carNumber.trim();
  const position = driver.position ?? null;
  if (position !== null && number.length > 0) {
    return `P${position} #${number}`;
  }
  if (number.length > 0) {
    return `#${number}`;
  }
  if (position !== null) {
    return `P${position}`;
  }
  return anonymous(driver.carIdx);
}
