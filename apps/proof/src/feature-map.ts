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
const SEPARATOR = /^\|[\s:|-]+\|$/;
const GAP = "Not proven: ";

/**
 * Reads the tables in `docs/factory/features/*.md`. The third column is
 * `Proven` or `Not proven: <why>`. Anything else in a table is an error, so a
 * feature can't be left without an answer or lost to a typing mistake.
 */
export function readFeatureMap(directory = FEATURE_MAP_DIR): Feature[] {
  const features: Feature[] = [];
  for (const file of readdirSync(directory).sort()) {
    if (!file.endsWith(".md") || /^(README|_)/.test(file)) {
      continue;
    }
    for (const line of tableRows(readFileSync(join(directory, file), "utf8"))) {
      const [, id, description, proof] = ROW.exec(line) ?? [];
      if (
        id === undefined ||
        description === undefined ||
        proof === undefined
      ) {
        throw new Error(
          `${file}: can't read this row. It must be "| \`id\` | what a user can do | Proven |", not "${line}"`,
        );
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

/** Every line under a table's header, up to the blank line that ends the table. */
function tableRows(markdown: string): string[] {
  const rows: string[] = [];
  let inTable = false;
  for (const line of markdown.split("\n").map((text) => text.trim())) {
    if (SEPARATOR.test(line)) {
      inTable = true;
    } else if (line === "") {
      inTable = false;
    } else if (inTable) {
      rows.push(line);
    }
  }
  return rows;
}
