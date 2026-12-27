import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Feature, readFeatureMap } from "./feature-map.js";
import { findProblems, type ProofRun } from "./verdict.js";

const proven: Feature = { id: "fuel", description: "See fuel", gap: null };
const gap: Feature = {
  id: "replay",
  description: "Replay a lap",
  gap: "needs Clerk keys",
};

function run(id: string, extra: Partial<ProofRun> = {}): ProofRun {
  return { tags: [id], name: `${id}.ts › works`, status: "passed", ...extra };
}

describe("findProblems", () => {
  it("accepts a passed proof beside an explained gap", () => {
    expect(findProblems([proven, gap], [run("fuel")], true)).toEqual([]);
  });

  it.each(["failed", "timedOut", "skipped", "interrupted", null] as const)(
    "refuses a proven feature whose proof ended as %s",
    (status) => {
      expect(
        findProblems([proven], [run("fuel", { status })], true),
      ).toHaveLength(1);
    },
  );

  it("refuses two proofs with one ID, even when both pass", () => {
    const runs = [run("fuel"), run("fuel", { name: "other.ts › works" })];
    expect(findProblems([proven], runs, true)).toEqual([
      "`fuel` has two proofs, fuel.ts › works and other.ts › works. Give each its own row.",
    ]);
  });

  it("refuses cases made in one loop that share an ID", () => {
    const runs = ["metric", "imperial"].map((units) =>
      run("fuel", { name: `fuel.ts › shows ${units}` }),
    );
    expect(findProblems([proven], runs, true)).toEqual([
      "`fuel` has two proofs, fuel.ts › shows metric and fuel.ts › shows imperial. Give each its own row.",
    ]);
  });

  it("allows one proof to be repeated", () => {
    expect(findProblems([proven], [run("fuel"), run("fuel")], true)).toEqual(
      [],
    );
  });

  it("asks for every proven feature only when the run must be complete", () => {
    expect(findProblems([proven], [], true)).toEqual([
      "The map calls `fuel` proven, with no proof.",
    ]);
    expect(findProblems([proven], [], false)).toEqual([]);
  });

  it("refuses a proof the map doesn't know, or calls a gap", () => {
    expect(findProblems([], [run("fuel")], false)).toEqual([
      "`fuel` has a proof but is not in the map.",
    ]);
    expect(findProblems([gap], [run("replay")], false)).toEqual([
      "`replay` has a proof but the map calls it a gap.",
    ]);
  });

  it("refuses a proof without exactly one tag", () => {
    for (const tags of [[], ["fuel", "slow"]]) {
      expect(findProblems([], [run("fuel", { tags })], false)).toEqual([
        "fuel.ts › works needs exactly one tag, its feature ID.",
      ]);
    }
  });
});

describe("readFeatureMap", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true });
    }
  });

  function mapWith(files: Record<string, string>): string {
    const directory = mkdtempSync(join(tmpdir(), "pitcrew-map-"));
    directories.push(directory);
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(directory, name), text);
    }
    return directory;
  }

  it("reads proven rows and gaps, and leaves the template and README out", () => {
    const row = "| `x`    | Do x  | Proven              |\n";
    expect(
      readFeatureMap(
        mapWith({
          "README.md": row,
          "_template.md": row,
          "area.md":
            "| ID | What | Proof |\n| --- | --- | --- |\n| `fuel` | See fuel | Proven |\n| `replay` | Replay a lap | Not proven: needs Clerk keys |\n",
        }),
      ),
    ).toEqual([proven, gap]);
  });

  it("refuses a repeated ID", () => {
    const row = "| `x` | Do x | Proven |\n";
    expect(() => readFeatureMap(mapWith({ "a.md": row, "b.md": row }))).toThrow(
      "twice",
    );
  });

  it("refuses a row with no answer", () => {
    expect(() =>
      readFeatureMap(mapWith({ "a.md": "| `x` | Do x | Later |\n" })),
    ).toThrow("must be");
  });

  it("reads PitCrew's own map", () => {
    expect(readFeatureMap().length).toBeGreaterThan(0);
  });
});
