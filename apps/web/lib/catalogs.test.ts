import { describe, expect, it } from "vitest";
import en from "../messages/en.json";
import ptBR from "../messages/pt-BR.json";
import { catalogDrift } from "./catalog-drift";

function leafPaths(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") {
    return [prefix];
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `catalog value at ${prefix || "<root>"} must be a string or object`,
    );
  }

  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix.length === 0 ? key : `${prefix}.${key}`;
    return leafPaths(child, path);
  });
}

describe("message catalogs", () => {
  it("keeps en and pt-BR on the same keys", () => {
    const english = leafPaths(en).sort();
    const portuguese = leafPaths(ptBR).sort();
    expect(portuguese).toEqual(english);
  });

  it("keeps ICU arguments and plural categories aligned in both locales", () => {
    expect(catalogDrift(en, ptBR)).toEqual([]);
  });

  it("does not ship empty strings", () => {
    for (const catalog of [en, ptBR]) {
      for (const path of leafPaths(catalog)) {
        const value = path.split(".").reduce<unknown>((current, key) => {
          if (typeof current !== "object" || current === null) {
            throw new Error(path);
          }
          return (current as Record<string, unknown>)[key];
        }, catalog);
        expect(typeof value === "string" && value.trim().length > 0, path).toBe(
          true,
        );
      }
    }
  });
});
