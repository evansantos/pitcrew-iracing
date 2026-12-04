import {
  type MessageFormatElement,
  parse,
  TYPE,
} from "@formatjs/icu-messageformat-parser";

/**
 * Categories this runtime accepts for pt-BR cardinal plurals.
 * Current CLDR includes `many` as well as `one` and `other`.
 */
export function ptBrPluralCategories(): readonly string[] {
  return new Intl.PluralRules("pt-BR").resolvedOptions().pluralCategories;
}

/** Every pt-BR cardinal plural must include these. `many` is valid but optional. */
const REQUIRED_PT_BR_PLURAL_CATEGORIES = ["one", "other"] as const;

const EXACT_PLURAL_SELECTOR = /^=\d+$/;

export interface CatalogDrift {
  path: string;
  kind: "placeholder" | "plural" | "icu";
  detail: string;
}

interface PluralUse {
  argument: string;
  categories: string[];
}

interface InspectedMessage {
  names: Set<string>;
  plurals: PluralUse[];
  error?: { kind: "plural" | "icu"; detail: string };
}

function walk(
  elements: readonly MessageFormatElement[],
  names: Set<string>,
  plurals: PluralUse[],
): void {
  for (const element of elements) {
    switch (element.type) {
      case TYPE.literal:
      case TYPE.pound:
        break;
      case TYPE.tag:
        walk(element.children, names, plurals);
        break;
      case TYPE.plural:
        names.add(element.value);
        if (element.pluralType !== "ordinal") {
          plurals.push({
            argument: element.value,
            categories: Object.keys(element.options),
          });
        }
        for (const option of Object.values(element.options)) {
          walk(option.value, names, plurals);
        }
        break;
      case TYPE.select:
        names.add(element.value);
        for (const option of Object.values(element.options)) {
          walk(option.value, names, plurals);
        }
        break;
      default:
        names.add(element.value);
    }
  }
}

function inspect(message: string): InspectedMessage {
  try {
    const names = new Set<string>();
    const plurals: PluralUse[] = [];
    walk(parse(message), names, plurals);
    return { names, plurals };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid ICU";
    if (detail.includes("MISSING_OTHER_CLAUSE")) {
      return {
        names: new Set(),
        plurals: [],
        error: {
          kind: "plural",
          detail: "plural is missing the required category other",
        },
      };
    }
    return {
      names: new Set(),
      plurals: [],
      error: { kind: "icu", detail },
    };
  }
}

function leaves(
  value: unknown,
  prefix: string,
  out: Map<string, string>,
): void {
  if (typeof value === "string") {
    out.set(prefix, value);
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `catalog value at ${prefix || "<root>"} must be a string or object`,
    );
  }
  for (const [key, child] of Object.entries(value)) {
    const path = prefix.length === 0 ? key : `${prefix}.${key}`;
    leaves(child, path, out);
  }
}

function formatNames(names: Set<string>): string {
  const sorted = [...names].sort();
  return sorted.length === 0
    ? "(none)"
    : sorted.map((name) => `{${name}}`).join(", ");
}

function pluralCategoryIssues(path: string, plural: PluralUse): CatalogDrift[] {
  const issues: CatalogDrift[] = [];
  const allowed = new Set(ptBrPluralCategories());
  const missing = REQUIRED_PT_BR_PLURAL_CATEGORIES.filter(
    (category) => !plural.categories.includes(category),
  );
  const invalid = plural.categories.filter(
    (category) =>
      !allowed.has(category) && !EXACT_PLURAL_SELECTOR.test(category),
  );
  if (missing.length > 0) {
    issues.push({
      path,
      kind: "plural",
      detail: `plural {${plural.argument}} is missing ${missing.join(", ")}`,
    });
  }
  if (invalid.length > 0) {
    issues.push({
      path,
      kind: "plural",
      detail: `plural {${plural.argument}} uses invalid categor${invalid.length === 1 ? "y" : "ies"} ${invalid.join(", ")}`,
    });
  }
  return issues;
}

/**
 * Differences that should fail CI: ICU argument names that do not match, and
 * pt-BR cardinal plurals that omit `one` or `other`, or use a category
 * `Intl.PluralRules("pt-BR")` does not list. `many` is allowed and not required.
 * Exact selectors such as `=0` are allowed.
 */
export function catalogDrift(
  english: unknown,
  portuguese: unknown,
): CatalogDrift[] {
  const englishLeaves = new Map<string, string>();
  const portugueseLeaves = new Map<string, string>();
  leaves(english, "", englishLeaves);
  leaves(portuguese, "", portugueseLeaves);

  const issues: CatalogDrift[] = [];
  const paths = [
    ...new Set([...englishLeaves.keys(), ...portugueseLeaves.keys()]),
  ].sort();

  for (const path of paths) {
    const englishMessage = englishLeaves.get(path);
    const portugueseMessage = portugueseLeaves.get(path);
    if (englishMessage === undefined || portugueseMessage === undefined) {
      continue;
    }

    const englishMessageInfo = inspect(englishMessage);
    const portugueseMessageInfo = inspect(portugueseMessage);
    if (englishMessageInfo.error) {
      issues.push({ path, ...englishMessageInfo.error });
    }
    if (portugueseMessageInfo.error) {
      issues.push({ path, ...portugueseMessageInfo.error });
    }
    if (englishMessageInfo.error || portugueseMessageInfo.error) {
      continue;
    }

    if (
      formatNames(englishMessageInfo.names) !==
      formatNames(portugueseMessageInfo.names)
    ) {
      issues.push({
        path,
        kind: "placeholder",
        detail: `en has ${formatNames(englishMessageInfo.names)}; pt-BR has ${formatNames(portugueseMessageInfo.names)}`,
      });
    }

    for (const plural of portugueseMessageInfo.plurals) {
      issues.push(...pluralCategoryIssues(path, plural));
    }
  }

  return issues;
}
