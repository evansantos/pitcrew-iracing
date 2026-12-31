/**
 * Same alphabet as `normalizeShareCode` in `apps/server/src/db/records.ts`.
 * A fragment that cannot be a share code never leaves the browser.
 */
const SHARE_CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;

/** Page that watches a shared session. The code is not part of this path. */
export function spectatorPath(locale: string): string {
  return `/${locale}/view`;
}

/**
 * Link a friend can open. The code is the fragment, which the browser does
 * not send to the server and which request logs therefore never hold.
 */
export function shareLinkUrl(
  origin: string,
  locale: string,
  code: string,
): string {
  const base = origin.replace(/\/+$/, "");
  return `${base}${spectatorPath(locale)}#${encodeURIComponent(code)}`;
}

/**
 * The share code from `location.hash`, or null when the fragment is missing,
 * empty, or not a share code. The path is never consulted.
 */
export function shareCodeFromHash(hash: string): string | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw.length === 0) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const code = decoded.trim().toUpperCase();
  return SHARE_CODE.test(code) ? code : null;
}

/** The share code in what somebody typed or pasted: the code or a whole link. */
export function shareCodeFromInput(input: string): string | null {
  return shareCodeFromHash(
    input.slice(input.indexOf("#") + 1).replace(/\s+/g, ""),
  );
}
