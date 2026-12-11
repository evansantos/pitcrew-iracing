import type { WebEnv } from "./env";

/**
 * Headers for document responses.
 *
 * `script-src` keeps `'unsafe-inline'` because Next.js 16 and Clerk inject
 * inline scripts. A nonce would turn that keyword off and break statically
 * rendered pages. `'unsafe-eval'` is development-only (the dev server).
 *
 * `connect-src` lists the API and the live socket by origin. There is no
 * `upgrade-insecure-requests`: that directive would rewrite a configured
 * `ws://` or `http://` endpoint and the live socket would fail.
 */
export function securityHeaders(
  env: WebEnv,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Security-Policy": contentSecurityPolicy(env, nodeEnv),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy":
      "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Opener-Policy": env.clerkEnabled
      ? "same-origin-allow-popups"
      : "same-origin",
  };
  if (nodeEnv === "production") {
    headers["Strict-Transport-Security"] =
      "max-age=63072000; includeSubDomains";
  }
  return headers;
}

export function contentSecurityPolicy(
  env: WebEnv,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string {
  const apiOrigin = originOf(env.apiUrl);
  const wsOrigin = originOf(env.wsUrl);
  const clerkOrigin =
    env.clerkFrontendHost === null ? null : `https://${env.clerkFrontendHost}`;
  const clerkSocket =
    env.clerkFrontendHost === null ? null : `wss://${env.clerkFrontendHost}`;
  const clerkFallback = env.clerkEnabled && env.clerkFrontendHost === null;

  const scriptSrc = sources([
    "'self'",
    "'unsafe-inline'",
    nodeEnv !== "production" ? "'unsafe-eval'" : null,
    clerkOrigin,
    clerkFallback ? "https://*.clerk.accounts.dev" : null,
    clerkFallback ? "https://*.clerk.com" : null,
    env.clerkEnabled ? "https://challenges.cloudflare.com" : null,
  ]);
  const connectSrc = sources([
    "'self'",
    apiOrigin,
    wsOrigin,
    clerkOrigin,
    clerkSocket,
    clerkFallback ? "https://*.clerk.accounts.dev" : null,
    clerkFallback ? "wss://*.clerk.accounts.dev" : null,
    clerkFallback ? "https://*.clerk.com" : null,
    clerkFallback ? "wss://*.clerk.com" : null,
    env.clerkEnabled ? "https://api.clerk.com" : null,
    env.clerkEnabled ? "https://clerk-telemetry.com" : null,
  ]);

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    `img-src ${sources([
      "'self'",
      "blob:",
      "data:",
      env.clerkEnabled ? "https://img.clerk.com" : null,
    ])}`,
    `connect-src ${connectSrc}`,
    `worker-src ${env.clerkEnabled ? "'self' blob:" : "'self'"}`,
    `frame-src ${
      env.clerkEnabled
        ? sources(["'self'", "https://challenges.cloudflare.com", clerkOrigin])
        : "'none'"
    }`,
    `form-action ${sources([
      "'self'",
      clerkOrigin,
      clerkFallback ? "https://*.clerk.accounts.dev" : null,
    ])}`,
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ];
  return directives.join("; ");
}

function originOf(url: string | null): string | null {
  if (url === null) {
    return null;
  }
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function sources(values: Array<string | null>): string {
  const unique: string[] = [];
  for (const value of values) {
    if (value !== null && !unique.includes(value)) {
      unique.push(value);
    }
  }
  return unique.join(" ");
}
