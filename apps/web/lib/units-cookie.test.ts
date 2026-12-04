import { describe, expect, it } from "vitest";
import { unitsCookieOptions } from "./units-cookie";

describe("unitsCookieOptions", () => {
  it("sets secure only in production", () => {
    expect(unitsCookieOptions("production").secure).toBe(true);
    expect(unitsCookieOptions("development").secure).toBe(false);
    expect(unitsCookieOptions(undefined).secure).toBe(false);
  });
});
