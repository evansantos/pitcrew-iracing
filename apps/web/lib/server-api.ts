import { auth } from "@clerk/nextjs/server";
import { type ApiClient, createApiClient } from "./api";
import { webEnv } from "./env";

/**
 * The API client for server components and server actions, signed in as the
 * current Clerk user. Null when sign-in is not configured.
 */
export async function serverApi(): Promise<ApiClient | null> {
  if (!webEnv.clerkEnabled) {
    return null;
  }
  const session = await auth();
  if (session.userId === null) {
    return null;
  }
  return createApiClient({
    baseUrl: webEnv.apiUrl,
    getToken: () => session.getToken(),
  });
}
