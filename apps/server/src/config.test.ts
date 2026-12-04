import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("uses local defaults", () => {
    expect(loadConfig({})).toEqual({
      host: "0.0.0.0",
      port: 3001,
      logLevel: "info",
    });
  });

  it("reads host, port, and log level", () => {
    expect(
      loadConfig({
        HOST: "127.0.0.1",
        PORT: "4000",
        LOG_LEVEL: "warn",
      }),
    ).toEqual({
      host: "127.0.0.1",
      port: 4000,
      logLevel: "warn",
    });
  });

  it("rejects a port that is not an integer in range", () => {
    expect(() => loadConfig({ PORT: "0" })).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: "nope" })).toThrow(/PORT/);
  });
});
