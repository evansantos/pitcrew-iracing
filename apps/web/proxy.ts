import { clerkMiddleware } from "@clerk/nextjs/server";
import type { NextRequest } from "next/server";
import createMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";
import {
  isProtectedPath,
  localeOfPath,
  signInPath,
  signUpPath,
} from "./lib/auth-routes";
import { webEnv } from "./lib/env";
import { securityHeaders } from "./lib/security-headers";

const intl = createMiddleware(routing);

function withSecurityHeaders(request: NextRequest) {
  const response = intl(request);
  for (const [name, value] of Object.entries(securityHeaders(webEnv))) {
    response.headers.set(name, value);
  }
  return response;
}

/**
 * Locale routing always runs. Clerk runs only when a publishable key is set,
 * so a checkout without keys still builds and serves the public pages.
 * Protected pages send a signed-out visitor to the sign-in page in their own
 * locale.
 */
export default webEnv.clerkEnabled
  ? clerkMiddleware(
      async (auth, request) => {
        if (isProtectedPath(request.nextUrl.pathname)) {
          await auth.protect();
        }
        return withSecurityHeaders(request);
      },
      (request) => {
        const locale = localeOfPath(request.nextUrl.pathname);
        return { signInUrl: signInPath(locale), signUpUrl: signUpPath(locale) };
      },
    )
  : withSecurityHeaders;

export const config = {
  matcher: "/((?!api|trpc|_next|_vercel|.*\\..*).*)",
};
