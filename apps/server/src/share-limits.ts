/** Limits on share links (EVA-26), close to the legacy registry's. */
export const SHARE_LIMITS = {
  /** Unrevoked, unexpired links one owner can have on sessions still running. */
  maxActiveLinksPerOwner: 10,
  defaultMaxViewers: 10,
  maxViewers: 25,
  defaultExpiresInMinutes: 240,
  minExpiresInMinutes: 5,
  maxExpiresInMinutes: 24 * 60,
} as const;
