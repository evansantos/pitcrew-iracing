export function driverHasConsentForName(driver: {
  consent: boolean;
  displayName: string | null;
}): boolean {
  return driver.consent || driver.displayName === null;
}
