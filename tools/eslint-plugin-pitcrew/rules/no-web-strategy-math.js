/**
 * Strategy and rival math stay on the server. Web code may format fields
 * the server sends, and tests may call core to build fixtures.
 */

const BANNED = new Set([
  "planFuel",
  "playerLapsToFlag",
  "timedRaceEndSeconds",
  "initialRivalState",
  "stepRivals",
  "rivalReport",
  "rivalGapS",
  "rivalRacePosition",
  "evaluateUndercut",
  "evaluateOvercut",
  "fitClassDegradation",
  "analyzeGapTrend",
]);

function isWebProductionFile(filename) {
  const normalized = filename.replaceAll("\\", "/");
  if (
    !normalized.includes("/apps/web/") &&
    !normalized.startsWith("apps/web/")
  ) {
    return false;
  }
  if (
    normalized.endsWith(".test.ts") ||
    normalized.endsWith(".test.tsx") ||
    normalized.endsWith("test-fixtures.ts")
  ) {
    return false;
  }
  return normalized.endsWith(".ts") || normalized.endsWith(".tsx");
}

function isBannedModule(source) {
  return (
    typeof source === "string" &&
    (/(^|\/)fuel-strategy(\.js)?$/.test(source) ||
      /(^|\/)core\/(src|dist)\/rivals(\.js)?$/.test(source))
  );
}

/** @type {import("eslint").Rule.RuleModule} */
const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow strategy and rival analysis calls from web production code.",
    },
    schema: [],
    messages: {
      banned:
        "Web code must not call {{name}}. Format the server's strategy or rivals block instead.",
      bannedImport:
        "Web code must not import the planner or rivals module. Use the server payload.",
    },
  },
  create(context) {
    const filename = context.filename ?? context.getFilename();
    if (!isWebProductionFile(filename)) {
      return {};
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") {
          return;
        }
        if (isBannedModule(node.source.value)) {
          context.report({ node, messageId: "bannedImport" });
        }
        for (const spec of node.specifiers) {
          if (spec.type !== "ImportSpecifier" || spec.importKind === "type") {
            continue;
          }
          const name =
            spec.imported.type === "Identifier"
              ? spec.imported.name
              : spec.imported.value;
          if (BANNED.has(name)) {
            context.report({
              node: spec,
              messageId: "banned",
              data: { name },
            });
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source && isBannedModule(node.source.value)) {
          context.report({ node, messageId: "bannedImport" });
        }
      },
    };
  },
};

export default rule;
