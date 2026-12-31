import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

const databaseUrl = "postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew";

describe("loadConfig", () => {
  it("requires NODE_ENV and DATABASE_URL and otherwise uses production-safe defaults", () => {
    expect(
      loadConfig({ NODE_ENV: "production", DATABASE_URL: databaseUrl }),
    ).toEqual({
      nodeEnv: "production",
      host: "127.0.0.1",
      port: 3001,
      logLevel: "info",
      corsOrigins: [],
      trustProxy: null,
      databaseUrl,
      migrationDatabaseUrl: null,
      databasePoolMax: 10,
      recordingRetentionDays: 30,
      objectStorage: null,
      auth: null,
    });
  });

  it("trusts no proxy unless TRUST_PROXY names one or says how many", () => {
    const trust = (TRUST_PROXY: string) =>
      loadConfig({ NODE_ENV: "test", DATABASE_URL: databaseUrl, TRUST_PROXY })
        .trustProxy;

    expect(trust("")).toBeNull();
    expect(trust("2")).toBe(2);
    expect(trust("172.16.0.0/12, 10.0.0.1,fdaa::/16")).toEqual([
      "172.16.0.0/12",
      "10.0.0.1",
      "fdaa::/16",
    ]);
  });

  it.each([
    "true",
    "TRUE",
    "*",
    "all",
    "0",
    "-1",
    "11",
    "0.0.0.0/0",
    "::/0",
    "10.0.0.1,0.0.0.0/1",
    "10.0.0.0/33",
    "10.0.0.0/",
    "10.0.0.1,",
    "proxy.example",
  ])("refuses TRUST_PROXY=%s", (TRUST_PROXY) => {
    expect(() =>
      loadConfig({ NODE_ENV: "test", DATABASE_URL: databaseUrl, TRUST_PROXY }),
    ).toThrow(/TRUST_PROXY: must be/);
  });

  it("refuses to boot when NODE_ENV is missing", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(
      /Invalid server config:[\s\S]*NODE_ENV/,
    );
  });

  it("refuses an unknown NODE_ENV instead of treating it as development", () => {
    expect(() => loadConfig({ NODE_ENV: "staging" })).toThrow(/NODE_ENV/);
  });

  it("reads host, port, log level, and the CORS allowlist", () => {
    expect(
      loadConfig({
        NODE_ENV: "development",
        HOST: "127.0.0.1",
        PORT: "4000",
        LOG_LEVEL: "warn",
        CORS_ORIGINS: "https://pit.example, http://localhost:3000",
        DATABASE_URL: databaseUrl,
      }),
    ).toEqual({
      nodeEnv: "development",
      host: "127.0.0.1",
      port: 4000,
      logLevel: "warn",
      corsOrigins: ["https://pit.example", "http://localhost:3000"],
      trustProxy: null,
      databaseUrl,
      migrationDatabaseUrl: null,
      databasePoolMax: 10,
      recordingRetentionDays: 30,
      objectStorage: null,
      auth: null,
    });
  });

  it("reads DATABASE_POOL_MAX and rejects a size outside 1 to 100", () => {
    expect(
      loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: databaseUrl,
        DATABASE_POOL_MAX: "4",
      }).databasePoolMax,
    ).toBe(4);
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: databaseUrl,
        DATABASE_POOL_MAX: "0",
      }),
    ).toThrow(/DATABASE_POOL_MAX/);
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: databaseUrl,
        DATABASE_POOL_MAX: "nope",
      }),
    ).toThrow(/DATABASE_POOL_MAX/);
  });

  it("refuses to boot when DATABASE_URL is missing or not postgres", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(
      /DATABASE_URL/,
    );
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: "mysql://localhost/pitcrew",
      }),
    ).toThrow(/DATABASE_URL/);
    expect(() =>
      loadConfig({ NODE_ENV: "production", DATABASE_URL: "not a url" }),
    ).toThrow(/DATABASE_URL/);
  });

  it("rejects a port that is not an integer in range", () => {
    expect(() => loadConfig({ NODE_ENV: "test", PORT: "0" })).toThrow(/PORT/);
    expect(() => loadConfig({ NODE_ENV: "test", PORT: "nope" })).toThrow(
      /PORT/,
    );
    expect(() => loadConfig({ NODE_ENV: "test", PORT: "65536" })).toThrow(
      /PORT/,
    );
  });

  it("rejects a wildcard or malformed CORS allowlist", () => {
    expect(() =>
      loadConfig({ NODE_ENV: "production", CORS_ORIGINS: "*" }),
    ).toThrow(/CORS_ORIGINS/);
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        CORS_ORIGINS: "https://pit.example/*",
      }),
    ).toThrow(/CORS_ORIGINS/);
    expect(() =>
      loadConfig({ NODE_ENV: "production", CORS_ORIGINS: "not a url" }),
    ).toThrow(/CORS_ORIGINS/);
  });

  it("rejects an unknown log level", () => {
    expect(() =>
      loadConfig({ NODE_ENV: "test", LOG_LEVEL: "verbose" }),
    ).toThrow(/LOG_LEVEL/);
  });
  it("reads sign-in settings and defaults the JWKS URL from the issuer", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: databaseUrl,
      AUTH_ISSUER: "https://clerk.pit.example/",
      AUTH_AUTHORIZED_PARTIES: "https://pit.example, http://localhost:3000",
    });
    expect(config.auth).toEqual({
      issuer: "https://clerk.pit.example/",
      jwksUrl: "https://clerk.pit.example/.well-known/jwks.json",
      authorizedParties: ["https://pit.example", "http://localhost:3000"],
    });
    expect(
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: databaseUrl,
        AUTH_ISSUER: "https://clerk.pit.example",
        AUTH_JWKS_URL: "https://keys.pit.example/jwks.json",
        AUTH_AUTHORIZED_PARTIES: "https://pit.example",
      }).auth?.jwksUrl,
    ).toBe("https://keys.pit.example/jwks.json");
  });

  it("requires the issuer and authorized parties together", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: databaseUrl,
        AUTH_ISSUER: "https://clerk.pit.example",
      }),
    ).toThrow(/AUTH_AUTHORIZED_PARTIES: is required/);
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: databaseUrl,
        AUTH_AUTHORIZED_PARTIES: "https://pit.example",
      }),
    ).toThrow(/AUTH_ISSUER: is required/);
  });

  it("rejects a sign-in issuer or JWKS URL that is not https", () => {
    for (const overrides of [
      { AUTH_ISSUER: "http://clerk.pit.example" },
      { AUTH_ISSUER: "not a url" },
      {
        AUTH_ISSUER: "https://clerk.pit.example",
        AUTH_JWKS_URL: "http://keys.pit.example/jwks.json",
      },
    ]) {
      expect(() =>
        loadConfig({
          NODE_ENV: "production",
          DATABASE_URL: databaseUrl,
          AUTH_AUTHORIZED_PARTIES: "https://pit.example",
          ...overrides,
        }),
      ).toThrow(ConfigError);
    }
  });

  it("rejects a wildcard in the authorized parties", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: databaseUrl,
        AUTH_ISSUER: "https://clerk.pit.example",
        AUTH_AUTHORIZED_PARTIES: "*",
      }),
    ).toThrow(ConfigError);
  });
});
