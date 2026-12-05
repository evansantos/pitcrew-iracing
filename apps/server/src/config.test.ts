import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("requires NODE_ENV and otherwise uses production-safe defaults", () => {
    expect(loadConfig({ NODE_ENV: "production" })).toEqual({
      nodeEnv: "production",
      host: "127.0.0.1",
      port: 3001,
      logLevel: "info",
      corsOrigins: [],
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
      }),
    ).toEqual({
      nodeEnv: "development",
      host: "127.0.0.1",
      port: 4000,
      logLevel: "warn",
      corsOrigins: ["https://pit.example", "http://localhost:3000"],
    });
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
