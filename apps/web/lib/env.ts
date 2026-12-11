/**
 * Every URL and key the web app reads from the environment, in one place.
 * Only `NEXT_PUBLIC_*` values reach the browser, and Next.js inlines them at
 * build time, so they are read by name below rather than through a loop.
 */

export interface WebEnvSource {
  NODE_ENV?: string | undefined;
  NEXT_PUBLIC_API_URL?: string | undefined;
  NEXT_PUBLIC_WS_URL?: string | undefined;
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?: string | undefined;
}

export interface WebEnv {
  /** REST base URL without a trailing slash, or null when production left it unset. */
  apiUrl: string | null;
  /** Telemetry socket base URL, derived from `apiUrl` unless set. */
  wsUrl: string | null;
  /** Sign-in is on only when a Clerk publishable key is set. */
  clerkEnabled: boolean;
  /** Frontend API host encoded in the publishable key, or null. */
  clerkFrontendHost: string | null;
}

/** The server's development default (apps/server PORT). */
export const DEV_API_URL = "http://localhost:3001";

export class WebEnvError extends Error {
  override name = "WebEnvError";
}

export function readWebEnv(source: WebEnvSource): WebEnv {
  const production = source.NODE_ENV === "production";
  const apiUrl =
    baseUrl("NEXT_PUBLIC_API_URL", source.NEXT_PUBLIC_API_URL, [
      "http:",
      "https:",
    ]) ?? (production ? null : DEV_API_URL);
  const wsUrl =
    baseUrl("NEXT_PUBLIC_WS_URL", source.NEXT_PUBLIC_WS_URL, ["ws:", "wss:"]) ??
    (apiUrl === null ? null : apiUrl.replace(/^http/, "ws"));
  const key = source.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim() ?? "";
  return {
    apiUrl,
    wsUrl,
    clerkEnabled: key.length > 0,
    clerkFrontendHost: clerkFrontendHost(key),
  };
}

/**
 * Clerk publishable keys end in the frontend API host, base64-encoded, with a
 * trailing `$`. A key we cannot decode leaves the host null; sign-in still
 * turns on from the key being present.
 */
export function clerkFrontendHost(publishableKey: string): string | null {
  const marker = publishableKey.startsWith("pk_live_")
    ? "pk_live_"
    : publishableKey.startsWith("pk_test_")
      ? "pk_test_"
      : null;
  if (marker === null) {
    return null;
  }
  const encoded = publishableKey.slice(marker.length);
  if (encoded.length === 0) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeBase64(encoded);
  } catch {
    return null;
  }
  const host = decoded.endsWith("$") ? decoded.slice(0, -1) : decoded;
  if (!/^[A-Za-z0-9.-]+$/.test(host) || !host.includes(".")) {
    return null;
  }
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    return null;
  }
  return host;
}

function decodeBase64(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const pad =
    normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return atob(normalized + pad);
}

function baseUrl(
  name: string,
  value: string | undefined,
  protocols: readonly string[],
): string | null {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new WebEnvError(`${name} must be an absolute URL`);
  }
  if (!protocols.includes(url.protocol)) {
    throw new WebEnvError(`${name} must use ${protocols.join(" or ")}`);
  }
  if (url.search !== "" || url.hash !== "" || url.username !== "") {
    throw new WebEnvError(
      `${name} must not have a query, fragment or credentials`,
    );
  }
  return url.href.replace(/\/+$/, "");
}

export const webEnv: WebEnv = readWebEnv({
  NODE_ENV: process.env.NODE_ENV,
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
  NEXT_PUBLIC_WS_URL: process.env.NEXT_PUBLIC_WS_URL,
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
});
