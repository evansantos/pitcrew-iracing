import type { Feature } from "./feature-map.js";

export interface ProofRun {
  /** The proof's tags without `@`. Exactly one is right: its feature ID. */
  tags: string[];
  /**
   * The proof's file and full title. Playwright keeps titles unique in a file,
   * so cases made in a loop differ here and `--repeat-each` runs don't.
   */
  name: string;
  /** Null when it never ran. */
  status: "passed" | "failed" | "timedOut" | "skipped" | "interrupted" | null;
}

/**
 * Every way the map and a run can disagree. An empty list means each feature
 * the map calls proven really was, once, by a proof that ran and passed.
 *
 * `complete` is for runs that must cover the whole map, as in CI. A local run
 * may pick a few proofs, so there only the ones it picked have to hold up.
 */
export function findProblems(
  features: readonly Feature[],
  runs: readonly ProofRun[],
  complete: boolean,
): string[] {
  const problems: string[] = [];
  const names = new Map<string, string>();

  for (const run of runs) {
    const [id, ...others] = run.tags;
    if (id === undefined || others.length > 0) {
      problems.push(`${run.name} needs exactly one tag, its feature ID.`);
      continue;
    }
    const known = names.get(id);
    if (known !== undefined && known !== run.name) {
      problems.push(
        `\`${id}\` has two proofs, ${known} and ${run.name}. Give each its own row.`,
      );
    }
    names.set(id, run.name);

    const feature = features.find((candidate) => candidate.id === id);
    if (feature === undefined) {
      problems.push(`\`${id}\` has a proof but is not in the map.`);
    } else if (feature.gap !== null) {
      problems.push(`\`${id}\` has a proof but the map calls it a gap.`);
    } else if (run.status !== "passed") {
      problems.push(
        `The map calls \`${id}\` proven, but its proof ${ending(run.status)}.`,
      );
    }
  }

  if (complete) {
    for (const { id, gap } of features) {
      if (gap === null && !names.has(id)) {
        problems.push(`The map calls \`${id}\` proven, with no proof.`);
      }
    }
  }
  return problems;
}

function ending(status: ProofRun["status"]): string {
  switch (status) {
    case null:
      return "never ran";
    case "skipped":
      return "was skipped";
    case "timedOut":
      return "timed out";
    case "interrupted":
      return "was interrupted";
    default:
      return status;
  }
}
