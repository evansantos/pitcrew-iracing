import { clerkMiddleware } from "@clerk/nextjs/server";
import createMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";
import {
  isProtectedPath,
  localeOfPath,
  signInPath,
  signUpPath,
} from "./lib/auth-routes";
import { webEnv } from "./lib/env";

const intl = createMiddleware(routing);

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
        return intl(request);
      },
      (request) => {
        const locale = localeOfPath(request.nextUrl.pathname);
        return { signInUrl: signInPath(locale), signUpUrl: signUpPath(locale) };
      },
    )
  : intl;

export const config = {
  matcher: "/((?!api|trpc|_next|_vercel|.*\\..*).*)",
};
