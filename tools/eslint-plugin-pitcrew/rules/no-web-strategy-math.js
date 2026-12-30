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

function isTsSource(name) {
  return /\.(ts|tsx|mts|cts)$/.test(name);
}

function isTestFile(name) {
  return (
    /\.test\.(ts|tsx|mts|cts)$/.test(name) ||
    name.endsWith("test-fixtures.ts") ||
    name.endsWith("test-fixtures.mts")
  );
}

function isWebProductionFile(filename) {
  const normalized = filename.replaceAll("\\", "/");
  if (
    !normalized.includes("/apps/web/") &&
    !normalized.startsWith("apps/web/")
  ) {
    return false;
  }
  if (isTestFile(normalized)) {
    return false;
  }
  return isTsSource(normalized);
}

function isCoreModule(source) {
  return (
    typeof source === "string" &&
    (source === "@pitcrew/core" ||
      source.startsWith("@pitcrew/core/") ||
      /(^|\/)fuel-strategy(\.js)?$/.test(source) ||
      /(^|\/)core\/(src|dist)\/rivals(\.js)?$/.test(source))
  );
}

function isBannedModule(source) {
  return (
    typeof source === "string" &&
    (/(^|\/)fuel-strategy(\.js)?$/.test(source) ||
      /(^|\/)core\/(src|dist)\/rivals(\.js)?$/.test(source))
  );
}

function importedName(spec) {
  if (spec.type !== "ImportSpecifier" && spec.type !== "ExportSpecifier") {
    return null;
  }
  const imported = spec.imported ?? spec.local;
  if (imported?.type === "Identifier") {
    return imported.name;
  }
  return imported?.value ?? null;
}

function isTypeOnlySpecifier(spec) {
  return spec.importKind === "type" || spec.exportKind === "type";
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

    const namespaces = new Set();

    function reportBanned(node, name) {
      context.report({
        node,
        messageId: "banned",
        data: { name },
      });
    }

    function checkNamedSpecifiers(node, specifiers, kindKey) {
      if (node[kindKey] === "type") {
        return;
      }
      for (const spec of specifiers) {
        if (isTypeOnlySpecifier(spec)) {
          continue;
        }
        const name = importedName(spec);
        if (name && BANNED.has(name)) {
          reportBanned(spec, name);
        }
      }
    }

    function valueImportOfBannedModule(node, specifiers, kindKey) {
      if (!node.source || !isBannedModule(node.source.value)) {
        return false;
      }
      if (node[kindKey] === "type") {
        return false;
      }
      if (
        specifiers.length > 0 &&
        specifiers.every((spec) => isTypeOnlySpecifier(spec))
      ) {
        return false;
      }
      return true;
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") {
          return;
        }
        if (valueImportOfBannedModule(node, node.specifiers, "importKind")) {
          context.report({ node, messageId: "bannedImport" });
        }
        checkNamedSpecifiers(node, node.specifiers, "importKind");
        if (isCoreModule(node.source.value)) {
          for (const spec of node.specifiers) {
            if (spec.type === "ImportNamespaceSpecifier") {
              namespaces.add(spec.local.name);
            }
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (valueImportOfBannedModule(node, node.specifiers, "exportKind")) {
          context.report({ node, messageId: "bannedImport" });
        }
        checkNamedSpecifiers(node, node.specifiers, "exportKind");
      },
      ExportAllDeclaration(node) {
        if (node.exportKind === "type") {
          return;
        }
        if (node.source && isBannedModule(node.source.value)) {
          context.report({ node, messageId: "bannedImport" });
        }
      },
      ImportExpression(node) {
        if (
          node.source?.type === "Literal" &&
          isBannedModule(node.source.value)
        ) {
          context.report({ node, messageId: "bannedImport" });
        }
      },
      MemberExpression(node) {
        if (node.computed || node.object.type !== "Identifier") {
          return;
        }
        if (!namespaces.has(node.object.name)) {
          return;
        }
        const name =
          node.property.type === "Identifier" ? node.property.name : null;
        if (name && BANNED.has(name)) {
          reportBanned(node, name);
        }
      },
      CallExpression(node) {
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "require" &&
          node.arguments[0]?.type === "Literal" &&
          isBannedModule(node.arguments[0].value)
        ) {
          context.report({ node, messageId: "bannedImport" });
        }
      },
    };
  },
};

export default rule;
