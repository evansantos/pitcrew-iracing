import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type CatalogDrift,
  catalogDrift,
  pluralCategories,
  ptBrPluralCategories,
} from "./catalog-drift";

interface CatalogPair {
  en: unknown;
  "pt-BR": unknown;
}

function load(name: string): CatalogPair {
  return JSON.parse(
    readFileSync(
      new URL(`./fixtures/catalog-drift/${name}`, import.meta.url),
      "utf8",
    ),
  ) as CatalogPair;
}

function drift(name: string): CatalogDrift[] {
  const pair = load(name);
  return catalogDrift(pair.en, pair["pt-BR"]);
}

describe("catalog drift fixtures", () => {
  it("accepts matching ICU placeholders", () => {
    expect(drift("placeholders-pass.json")).toEqual([]);
  });

  it("rejects a placeholder that exists in only one catalog", () => {
    expect(drift("placeholders-fail.json")).toEqual([
      {
        path: "fuel.laps",
        kind: "placeholder",
        detail: "en has {laps}; pt-BR has (none)",
      },
    ]);
  });

  it("accepts a pt-BR plural that has one and other", () => {
    expect(drift("plurals-pass.json")).toEqual([]);
  });

  it("accepts a pt-BR plural that also has many", () => {
    expect(ptBrPluralCategories()).toEqual(
      expect.arrayContaining(["many", "one", "other"]),
    );
    expect(drift("plurals-many-pass.json")).toEqual([]);
  });

  it("rejects a pt-BR plural that is missing one", () => {
    expect(drift("plurals-missing-one.json")).toEqual([
      {
        path: "fuel.laps",
        kind: "plural",
        detail: "pt-BR plural {laps} is missing one",
      },
    ]);
  });

  it("rejects a pt-BR plural that is missing other", () => {
    expect(drift("plurals-missing-other.json")).toEqual([
      {
        path: "fuel.laps",
        kind: "plural",
        detail: "pt-BR plural is missing the required category other",
      },
    ]);
  });

  it("rejects a pt-BR plural category Portuguese does not use", () => {
    expect(drift("plurals-invalid-category.json")).toEqual([
      {
        path: "fuel.laps",
        kind: "plural",
        detail: "pt-BR plural {laps} uses invalid category few",
      },
    ]);
  });
  it("accepts arguments whose names and types match", () => {
    expect(drift("placeholders-type-pass.json")).toEqual([]);
  });

  it("rejects {x, number} in one catalog and {x} in the other", () => {
    expect(drift("placeholders-type-fail.json")).toEqual([
      {
        path: "fuel.laps",
        kind: "placeholder",
        detail: "en has {laps, number}; pt-BR has {laps}",
      },
    ]);
  });

  it("rejects an en plural that is missing one", () => {
    expect(drift("plurals-en-missing-one.json")).toEqual([
      {
        path: "fuel.laps",
        kind: "plural",
        detail: "en plural {laps} is missing one",
      },
    ]);
  });

  it("checks each locale's plural categories against its own rules", () => {
    expect(pluralCategories("en")).not.toContain("many");
    expect(drift("plurals-en-invalid-category.json")).toEqual([
      {
        path: "fuel.laps",
        kind: "plural",
        detail: "en plural {laps} uses invalid category many",
      },
    ]);
  });
});
