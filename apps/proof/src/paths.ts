import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
/** Screenshots, logs and `summary.md`. Emptied at the start of a run, never at the end. */
export const EVIDENCE_DIR = join(REPO_ROOT, "apps/proof/evidence");
export const FEATURE_MAP_DIR = join(REPO_ROOT, "docs/factory/features");
