import { describe, expect, it } from "vitest";
import { CORE_UNIT_SYSTEM } from "./index.js";

describe("core package", () => {
  it("keeps domain values in SI", () => {
    expect(CORE_UNIT_SYSTEM).toBe("SI");
  });
});
