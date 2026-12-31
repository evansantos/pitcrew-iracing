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
    const databaseUrl = "postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew";

    expect(withDevNodeEnv({})).not.toHaveProperty("DATABASE_URL");
    expect(loadConfig(withDevNodeEnv({ DATABASE_URL: databaseUrl }))).toEqual({
      nodeEnv: "development",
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
});
