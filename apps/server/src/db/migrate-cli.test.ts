import { describe, expect, it } from "vitest";
import { databaseUrlForMigration, loadConfig } from "../config.js";

const databaseUrl = "postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew";
const directUrl = "postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew_direct";

describe("databaseUrlForMigration", () => {
  it("uses MIGRATION_DATABASE_URL when it is set", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: databaseUrl,
      MIGRATION_DATABASE_URL: directUrl,
    });
    expect(databaseUrlForMigration(config)).toBe(directUrl);
  });

  it("falls back to DATABASE_URL when the direct URL is unset", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: databaseUrl,
    });
    expect(databaseUrlForMigration(config)).toBe(databaseUrl);
  });
});
