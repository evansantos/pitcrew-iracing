import { defineConfig, devices } from "@playwright/test";
import { WEB_URL } from "./src/addresses.js";

/**
 * Proof runs: the built server and the built web app, a real database, and a
 * browser that does what a user does. See docs/factory/features/README.md.
 */
export default defineConfig({
  testDir: "./tests",
  outputDir: "./test-results",
  globalSetup: "./src/environment.ts",
  reporter: [["list"], ["./src/evidence-reporter.ts"]],
  // Each proof has its own owner, relay and session, so they can overlap. They
  // still share one address, so pairing and joining stay under 10 a minute each.
  fullyParallel: true,
  workers: 4,
  // A failing proof is news, not noise, so it is never retried into a pass.
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: WEB_URL,
    locale: "en-US",
    timezoneId: "UTC",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
