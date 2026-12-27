import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import { type Feature, readFeatureMap } from "./feature-map.js";
import { EVIDENCE_DIR } from "./paths.js";

/**
 * Writes `evidence/summary.md`: every feature in the map, whether this run
 * proved it, and what it saw. Fails the run when the map and the tests
 * disagree, so neither can drift from the other unnoticed.
 */
export default class EvidenceReporter implements Reporter {
  private features: Feature[] = [];
  private problems: string[] = [];
  private readonly results = new Map<string, TestResult>();

  onBegin(_config: unknown, suite: Suite): void {
    this.features = readFeatureMap();
    const tested = new Set(suite.allTests().map(idOf));
    for (const id of tested) {
      const feature = this.features.find((candidate) => candidate.id === id);
      if (feature === undefined) {
        this.problems.push(`\`${id}\` has a test but is not in the map.`);
      } else if (feature.gap !== null) {
        this.problems.push(`\`${id}\` has a test but the map calls it a gap.`);
      }
    }
    // A local run may pick a few tests. CI runs them all, so there a feature
    // the map calls proven must have one.
    if (process.env.CI !== undefined) {
      for (const { id, gap } of this.features) {
        if (gap === null && !tested.has(id)) {
          this.problems.push(`The map calls \`${id}\` proven, with no test.`);
        }
      }
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    this.results.set(idOf(test), result);
  }

  async onEnd(result: FullResult): Promise<{ status: FullResult["status"] }> {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    writeFileSync(join(EVIDENCE_DIR, "summary.md"), this.summary());
    for (const problem of this.problems) {
      console.error(`Feature map: ${problem}`);
    }
    return { status: this.problems.length > 0 ? "failed" : result.status };
  }

  printsToStdio(): boolean {
    return false;
  }

  private summary(): string {
    const proven = this.features.filter(
      ({ id }) => this.results.get(id)?.status === "passed",
    ).length;
    return [
      "## Proof run",
      "",
      `${proven} of ${this.features.length} mapped features proven against the real app.`,
      "",
      ...this.problems.map((problem) => `- **Feature map:** ${problem}`),
      ...(this.problems.length > 0 ? [""] : []),
      "| Feature | What a user can do | Result | Screenshots |",
      "| --- | --- | --- | --- |",
      ...this.features.map((feature) => this.row(feature)),
      "",
    ].join("\n");
  }

  private row({ id, description, gap }: Feature): string {
    const result = this.results.get(id);
    const outcome =
      result === undefined
        ? `Not proven: ${gap ?? "not run"}`
        : result.status === "passed"
          ? "Passed"
          : `**${result.status}**`;
    const shots = (result?.attachments ?? [])
      .filter((item) => item.contentType === "image/png" && item.path)
      .map((item) => `${id}/${basename(item.path ?? "")}`);
    return `| \`${id}\` | ${description} | ${outcome} | ${shots.join("<br>")} |`;
  }
}

function idOf(test: TestCase): string {
  return test.tags.map((tag) => tag.replace(/^@/, "")).join("+") || test.title;
}
