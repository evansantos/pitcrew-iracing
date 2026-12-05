import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { withDevNodeEnv } from "./dev.js";

describe("withDevNodeEnv", () => {
  it("sets NODE_ENV to development only when it is unset", () => {
    const env = { HOST: "0.0.0.0" };
    const result = withDevNodeEnv(env);

    expect(result.NODE_ENV).toBe("development");
    expect(result.HOST).toBe("0.0.0.0");
    expect(result.PORT).toBeUndefined();
    expect(result.LOG_LEVEL).toBeUndefined();
    expect(result.CORS_ORIGINS).toBeUndefined();
    expect(env).not.toHaveProperty("NODE_ENV");
  });

  it("leaves an explicit NODE_ENV alone", () => {
    const env = { NODE_ENV: "production", HOST: "0.0.0.0" };

    expect(withDevNodeEnv(env)).toBe(env);
    expect(env.NODE_ENV).toBe("production");
  });

  it("uses Zod defaults for everything except the dev NODE_ENV", () => {
    expect(loadConfig(withDevNodeEnv({}))).toEqual({
      nodeEnv: "development",
      host: "127.0.0.1",
      port: 3001,
      logLevel: "info",
      corsOrigins: [],
    });
  });
});
