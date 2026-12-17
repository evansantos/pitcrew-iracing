import { describe, expect, it } from "vitest";
import { DEV_API_URL, readWebEnv } from "./env";
import { contentSecurityPolicy, securityHeaders } from "./security-headers";

const dev = readWebEnv({ NODE_ENV: "development" });

describe("contentSecurityPolicy", () => {
  it("allows the local API and live socket in development and does not upgrade them", () => {
    const policy = contentSecurityPolicy(dev, "development");
    expect(policy).toContain(
      "connect-src 'self' http://localhost:3001 ws://localhost:3001",
    );
    expect(policy).toContain("'unsafe-eval'");
    expect(policy).not.toContain("upgrade-insecure-requests");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("script-src-attr 'none'");
  });

  it("pins production connect-src to the configured API and socket", () => {
    const env = readWebEnv({
      NODE_ENV: "production",
      NEXT_PUBLIC_API_URL: "https://api.pit.example",
      NEXT_PUBLIC_WS_URL: "wss://live.pit.example",
    });
    const policy = contentSecurityPolicy(env, "production");
    expect(policy).toContain(
      "connect-src 'self' https://api.pit.example wss://live.pit.example",
    );
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy).not.toContain("http://localhost:3001");
    expect(policy).not.toContain("upgrade-insecure-requests");
  });

  it("keeps an http API reachable in production", () => {
    const env = readWebEnv({
      NODE_ENV: "production",
      NEXT_PUBLIC_API_URL: "http://api.internal:3001",
    });
    const policy = contentSecurityPolicy(env, "production");
    expect(policy).toContain("http://api.internal:3001");
    expect(policy).toContain("ws://api.internal:3001");
    expect(policy).not.toContain("upgrade-insecure-requests");
  });

  it("allows the Clerk host from the publishable key and not a wildcard", () => {
    const host = "happy-panda-1.clerk.accounts.dev";
    const env = readWebEnv({
      NODE_ENV: "production",
      NEXT_PUBLIC_API_URL: "https://api.pit.example",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from(`${host}$`).toString("base64url")}`,
    });
    const policy = contentSecurityPolicy(env, "production");
    expect(policy).toContain(`https://${host}`);
    expect(policy).toContain(`wss://${host}`);
    expect(policy).toContain("https://challenges.cloudflare.com");
    expect(policy).toContain("https://img.clerk.com");
    expect(policy).not.toContain("*.clerk.accounts.dev");
  });

  it("falls back to Clerk wildcards when the key does not decode", () => {
    const env = readWebEnv({
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_not-base64",
    });
    const policy = contentSecurityPolicy(env, "development");
    expect(policy).toContain("https://*.clerk.accounts.dev");
    expect(policy).toContain("wss://*.clerk.accounts.dev");
  });
});

describe("securityHeaders", () => {
  it("sends the baseline headers and HSTS only in production", () => {
    const devHeaders = securityHeaders(dev, "development");
    expect(devHeaders["X-Content-Type-Options"]).toBe("nosniff");
    expect(devHeaders["X-Frame-Options"]).toBe("DENY");
    expect(devHeaders["Referrer-Policy"]).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(devHeaders["Cross-Origin-Opener-Policy"]).toBe("same-origin");
    expect(devHeaders["Strict-Transport-Security"]).toBeUndefined();
    expect(devHeaders["Content-Security-Policy"]).toContain(DEV_API_URL);

    const prod = securityHeaders(
      readWebEnv({
        NODE_ENV: "production",
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_not-base64",
      }),
      "production",
    );
    expect(prod["Strict-Transport-Security"]).toBe(
      "max-age=63072000; includeSubDomains",
    );
    expect(prod["Cross-Origin-Opener-Policy"]).toBe("same-origin-allow-popups");
  });
});
