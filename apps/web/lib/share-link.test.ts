import { describe, expect, it } from "vitest";
import { shareCodeFromHash, shareLinkUrl, spectatorPath } from "./share-link";

describe("share links", () => {
  it("keeps the code in the fragment and out of the path", () => {
    const href = shareLinkUrl("https://pit.example/", "pt-BR", "AB23CD");
    const url = new URL(href);
    expect(spectatorPath("pt-BR")).toBe("/pt-BR/view");
    expect(url.pathname).toBe("/pt-BR/view");
    expect(url.search).toBe("");
    expect(url.hash).toBe("#AB23CD");
    expect(url.pathname.includes("AB23CD")).toBe(false);
    expect(href.includes("/view/AB23CD")).toBe(false);
  });

  it("reads a code from the fragment and ignores a missing one", () => {
    expect(shareCodeFromHash("#AB23CD")).toBe("AB23CD");
    expect(shareCodeFromHash("#ab23cd")).toBe("AB23CD");
    expect(shareCodeFromHash("#%41B23CD")).toBe("AB23CD");
    expect(shareCodeFromHash("")).toBeNull();
    expect(shareCodeFromHash("#")).toBeNull();
    expect(shareCodeFromHash("#%")).toBeNull();
    expect(shareCodeFromHash("#NOPE")).toBeNull();
    expect(shareCodeFromHash("#AB23C0")).toBeNull();
  });
});
