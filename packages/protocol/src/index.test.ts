import { describe, expect, it } from "vitest";
import { PROTOCOL_PACKAGE } from "./index.js";

describe("protocol package", () => {
  it("is the wire-contract workspace", () => {
    expect(PROTOCOL_PACKAGE).toBe("@pitcrew/protocol");
  });
});
