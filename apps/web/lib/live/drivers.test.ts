import { describe, expect, it } from "vitest";
import { otherDriverLabel } from "./drivers";

const anonymous = (carIdx: number) => `Driver ${carIdx}`;

describe("otherDriverLabel", () => {
  it("shows a name only with explicit consent", () => {
    expect(
      otherDriverLabel(
        {
          carIdx: 7,
          carNumber: "11",
          position: 3,
          consent: true,
          displayName: "Ada",
        },
        anonymous,
      ),
    ).toBe("Ada");
    expect(
      otherDriverLabel(
        {
          carIdx: 7,
          carNumber: "11",
          position: 3,
          consent: false,
          displayName: "Ada",
        },
        anonymous,
      ),
    ).toBe("P3 #11");
  });

  it("falls back to the car number, then Driver N", () => {
    expect(
      otherDriverLabel(
        {
          carIdx: 7,
          carNumber: "11",
          position: null,
          consent: false,
          displayName: null,
        },
        anonymous,
      ),
    ).toBe("#11");
    expect(
      otherDriverLabel(
        {
          carIdx: 7,
          carNumber: " ",
          position: null,
          consent: false,
          displayName: null,
        },
        anonymous,
      ),
    ).toBe("Driver 7");
  });
});
