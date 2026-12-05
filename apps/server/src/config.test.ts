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
      databaseUrl,
      databasePoolMax: 10,
    });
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
      databaseUrl,
      databasePoolMax: 10,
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
});
