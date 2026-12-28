import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type {
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import { type Feature, readFeatureMap } from "./feature-map.js";
import { EVIDENCE_DIR, REPO_ROOT } from "./paths.js";
import { findProblems } from "./verdict.js";

/**
 * Writes `evidence/summary.md`: every feature in the map, whether this run
 * proved it, and what it saw. Fails the run when the map and the proofs
 * disagree, so neither can drift from the other unnoticed.
 */
export default class EvidenceReporter implements Reporter {
  private proofs: TestCase[] = [];
  private readonly results = new Map<TestCase, TestResult>();

  onBegin(_config: unknown, suite: Suite): void {
    this.proofs = suite.allTests();
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    this.results.set(test, result);
  }

  async onEnd(
    result: FullResult,
  ): Promise<{ status: FullResult["status"] } | undefined> {
    const features = readFeatureMap();
    const problems = findProblems(
      features,
      this.proofs.map((test) => ({
        tags: tagsOf(test),
        // After the root, the project and the file come the titles.
        name: [
          relative(REPO_ROOT, test.location.file),
          ...test.titlePath().slice(3),
        ].join(" › "),
        status: this.results.get(test)?.status ?? null,
      })),
      process.env.CI !== undefined,
    );
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    writeFileSync(
      join(EVIDENCE_DIR, "summary.md"),
      this.summary(features, problems),
    );
    for (const problem of problems) {
      console.error(`Feature map: ${problem}`);
    }
    return problems.length > 0 && result.status === "passed"
      ? { status: "failed" }
      : undefined;
  }

  printsToStdio(): boolean {
    return false;
  }

  private summary(features: Feature[], problems: string[]): string {
    const passed = features.filter(
      ({ id }) => this.resultFor(id)?.status === "passed",
    ).length;
    return [
      "## Proof run",
      "",
      `${passed} of ${features.length} mapped features proven against the real app.`,
      "",
      ...problems.map((problem) => `- **Feature map:** ${problem}`),
      ...(problems.length > 0 ? [""] : []),
      "| Feature | What a user can do | Result | Screenshots |",
      "| --- | --- | --- | --- |",
      ...features.map((feature) => this.row(feature)),
      "",
    ].join("\n");
  }

  private row({ id, description, gap }: Feature): string {
    const result = this.resultFor(id);
    const outcome =
      result === undefined
        ? `Not proven: ${gap ?? "not run"}`
        : result.status === "passed"
          ? "Passed"
          : `**${result.status}**`;
    return `| \`${id}\` | ${description} | ${outcome} | ${screenshots(id).join("<br>")} |`;
  }

  private resultFor(id: string): TestResult | undefined {
    const proof = this.proofs.find((test) => tagsOf(test).includes(id));
    return proof === undefined ? undefined : this.results.get(proof);
  }
}

/** The screenshots `capture` saved, as paths a reader can open from the summary. */
function screenshots(id: string): string[] {
  const directory = join(EVIDENCE_DIR, id);
  return existsSync(directory)
    ? readdirSync(directory)
        .filter((file) => file.endsWith(".png"))
        .sort()
        .map((file) => `${id}/${file}`)
    : [];
}

function tagsOf(test: TestCase): string[] {
  return test.tags.map((tag) => tag.replace(/^@/, ""));
}
