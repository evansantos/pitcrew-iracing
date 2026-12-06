import {
  type MessageFormatElement,
  parse,
  TYPE,
} from "@formatjs/icu-messageformat-parser";

/** Cardinal plural categories this runtime's CLDR data lists for a locale. */
export function pluralCategories(locale: string): readonly string[] {
  return new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
}

/**
 * Categories this runtime accepts for pt-BR cardinal plurals.
 * Current CLDR includes `many` as well as `one` and `other`.
 */
export function ptBrPluralCategories(): readonly string[] {
  return pluralCategories("pt-BR");
}

/**
 * Every cardinal plural, in every locale, must include these. Other categories
 * the locale lists, such as pt-BR's `many`, are valid but optional.
 */
const REQUIRED_PLURAL_CATEGORIES = ["one", "other"] as const;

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

/**
 * One ICU argument as `name` plus its element type, written the way it reads
 * in a message: `{laps}`, `{laps, number}`, `{laps, plural}`. `{x}` and
 * `{x, number}` format differently, so they do not match.
 */
type TypedArgument = string;

interface InspectedMessage {
  names: Set<TypedArgument>;
  plurals: PluralUse[];
  error?: { kind: "plural" | "icu"; detail: string };
}

function typed(name: string, type: string | null): TypedArgument {
  return type === null ? `{${name}}` : `{${name}, ${type}}`;
}

function walk(
  elements: readonly MessageFormatElement[],
  names: Set<TypedArgument>,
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
      case TYPE.argument:
        names.add(typed(element.value, null));
        break;
      case TYPE.number:
        names.add(typed(element.value, "number"));
        break;
      case TYPE.date:
        names.add(typed(element.value, "date"));
        break;
      case TYPE.time:
        names.add(typed(element.value, "time"));
        break;
      case TYPE.plural:
        if (element.pluralType === "ordinal") {
          names.add(typed(element.value, "selectordinal"));
        } else {
          names.add(typed(element.value, "plural"));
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
        names.add(typed(element.value, "select"));
        for (const option of Object.values(element.options)) {
          walk(option.value, names, plurals);
        }
        break;
      default:
        assertNever(element);
    }
  }
}

function assertNever(element: never): never {
  throw new Error(`unknown ICU element ${JSON.stringify(element)}`);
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

function formatNames(names: Set<TypedArgument>): string {
  const sorted = [...names].sort();
  return sorted.length === 0 ? "(none)" : sorted.join(", ");
}

function pluralCategoryIssues(
  path: string,
  locale: string,
  plural: PluralUse,
): CatalogDrift[] {
  const issues: CatalogDrift[] = [];
  const allowed = new Set(pluralCategories(locale));
  const missing = REQUIRED_PLURAL_CATEGORIES.filter(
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
      detail: `${locale} plural {${plural.argument}} is missing ${missing.join(", ")}`,
    });
  }
  if (invalid.length > 0) {
    issues.push({
      path,
      kind: "plural",
      detail: `${locale} plural {${plural.argument}} uses invalid categor${invalid.length === 1 ? "y" : "ies"} ${invalid.join(", ")}`,
    });
  }
  return issues;
}

/**
 * Differences that should fail CI: ICU arguments whose name or element type
 * do not match (`{x}` and `{x, number}` differ), and cardinal plurals, in
 * either locale, that omit `one` or `other` or use a category
 * `Intl.PluralRules(locale)` does not list. Optional categories such as
 * pt-BR's `many` are allowed. Exact selectors such as `=0` are allowed.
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
      issues.push(located(path, "en", englishMessageInfo.error));
    }
    if (portugueseMessageInfo.error) {
      issues.push(located(path, "pt-BR", portugueseMessageInfo.error));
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

    for (const plural of englishMessageInfo.plurals) {
      issues.push(...pluralCategoryIssues(path, "en", plural));
    }
    for (const plural of portugueseMessageInfo.plurals) {
      issues.push(...pluralCategoryIssues(path, "pt-BR", plural));
    }
  }

  return issues;
}

function located(
  path: string,
  locale: string,
  error: NonNullable<InspectedMessage["error"]>,
): CatalogDrift {
  return { path, kind: error.kind, detail: `${locale} ${error.detail}` };
}
