import { describe, expect, it } from "vitest";
import { cn } from "./utils";

describe("cn", () => {
  it("joins class names and lets the later tailwind class win", () => {
    expect(cn("px-2", "px-4")).toBe("px-4");
  });
});
