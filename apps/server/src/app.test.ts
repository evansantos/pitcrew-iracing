import { afterEach, describe, expect, it } from "vitest";
import { buildServer } from "./app.js";

describe("server", () => {
  const apps: Array<ReturnType<typeof buildServer>> = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map(async (app) => app.close()));
  });

  it("answers /health", async () => {
    const app = buildServer({ logLevel: "silent" });
    apps.push(app);

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("hides internal error details", async () => {
    const app = buildServer({ logLevel: "silent" });
    apps.push(app);
    app.get("/boom", async () => {
      throw new Error("secret details");
    });

    const response = await app.inject({ method: "GET", url: "/boom" });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: "internal_error",
      message: "Internal server error",
    });
  });
});
