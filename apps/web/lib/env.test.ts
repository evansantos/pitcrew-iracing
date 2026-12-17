import { describe, expect, it } from "vitest";
import { DEV_API_URL, readWebEnv, WebEnvError } from "./env";

describe("readWebEnv", () => {
  it("defaults to the local server outside production", () => {
    expect(readWebEnv({ NODE_ENV: "development" })).toEqual({
      apiUrl: DEV_API_URL,
      wsUrl: "ws://localhost:3001",
      clerkEnabled: false,
      clerkFrontendHost: null,
    });
  });

  it("leaves the API unset in production rather than calling localhost", () => {
    expect(readWebEnv({ NODE_ENV: "production" })).toEqual({
      apiUrl: null,
      wsUrl: null,
      clerkEnabled: false,
      clerkFrontendHost: null,
    });
  });

  it("derives the socket URL from the API URL and drops a trailing slash", () => {
    const env = readWebEnv({
      NODE_ENV: "production",
      NEXT_PUBLIC_API_URL: " https://api.pit.example/ ",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_abc",
    });
    expect(env).toEqual({
      apiUrl: "https://api.pit.example",
      wsUrl: "wss://api.pit.example",
      clerkEnabled: true,
      clerkFrontendHost: null,
    });
  });

  it("reads the Clerk frontend host out of a publishable key", () => {
    const host = "happy-panda-1.clerk.accounts.dev";
    const key = `pk_test_${Buffer.from(`${host}$`).toString("base64url")}`;
    expect(
      readWebEnv({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: key }).clerkFrontendHost,
    ).toBe(host);
    expect(
      readWebEnv({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_" })
        .clerkFrontendHost,
    ).toBe(null);
  });

  it("keeps an explicit socket URL", () => {
    expect(
      readWebEnv({
        NEXT_PUBLIC_API_URL: "https://api.pit.example",
        NEXT_PUBLIC_WS_URL: "wss://live.pit.example/",
      }).wsUrl,
    ).toBe("wss://live.pit.example");
  });

  it("refuses bad URLs", () => {
    for (const source of [
      { NEXT_PUBLIC_API_URL: "api.pit.example" },
      { NEXT_PUBLIC_API_URL: "ftp://api.pit.example" },
      { NEXT_PUBLIC_API_URL: "https://user:pw@api.pit.example" },
      { NEXT_PUBLIC_API_URL: "https://api.pit.example/?x=1" },
      { NEXT_PUBLIC_WS_URL: "https://live.pit.example" },
    ]) {
      expect(() => readWebEnv(source)).toThrow(WebEnvError);
    }
  });

  it("treats a blank Clerk key as off", () => {
    expect(
      readWebEnv({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "   " }).clerkEnabled,
    ).toBe(false);
  });
});
