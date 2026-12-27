import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FEATURE_MAP_DIR } from "./paths.js";

export interface Feature {
  id: string;
  description: string;
  /** Null when a test proves it, otherwise why nothing does. */
  gap: string | null;
}

const ROW = /^\|\s*`([a-z0-9-]+)`\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|$/;
const GAP = "Not proven: ";

/**
 * Reads the tables in `docs/factory/features/*.md`. The third column is
 * `Proven` or `Not proven: <why>`; anything else is an error, so a feature
 * can't be left without an answer.
 */
export function readFeatureMap(directory = FEATURE_MAP_DIR): Feature[] {
  const features: Feature[] = [];
  for (const file of readdirSync(directory).sort()) {
    if (!file.endsWith(".md") || /^(README|_)/.test(file)) {
      continue;
    }
    for (const line of readFileSync(join(directory, file), "utf8").split(
      "\n",
    )) {
      const [, id, description, proof] = ROW.exec(line) ?? [];
      if (
        id === undefined ||
        description === undefined ||
        proof === undefined
      ) {
        continue;
      }
      if (features.some((feature) => feature.id === id)) {
        throw new Error(`${file}: \`${id}\` is in the feature map twice`);
      }
      if (proof !== "Proven" && !proof.startsWith(GAP)) {
        throw new Error(
          `${file}: \`${id}\` must be "Proven" or "${GAP}<why>", not "${proof}"`,
        );
      }
      features.push({
        id,
        description,
        gap: proof === "Proven" ? null : proof.slice(GAP.length),
      });
    }
  }
  return features;
}
