/**
 * Live, ingest, and replay must not trust JSON. Wire messages go through
 * parseWireMessage; REST bodies go through the protocol Zod schemas.
 * Stored recording lines were already accepted by ingest.
 */

function normalized(filename) {
  return filename.replaceAll("\\", "/");
}

function isTestFile(filename) {
  const name = normalized(filename);
  return (
    name.endsWith(".test.ts") ||
    name.endsWith(".test.tsx") ||
    name.endsWith("test-fixtures.ts")
  );
}

function inScope(filename) {
  const name = normalized(filename);
  if (isTestFile(name)) {
    return false;
  }
  if (
    name.includes("/apps/server/src/recording.ts") ||
    name.endsWith("apps/server/src/recording.ts")
  ) {
    return false;
  }
  return (
    name.includes("/apps/web/") ||
    name.startsWith("apps/web/") ||
    name.includes("/apps/server/src/ingest.ts") ||
    name.endsWith("apps/server/src/ingest.ts")
  );
}

function unwrap(node) {
  let current = node;
  while (
    current &&
    (current.type === "ChainExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "AwaitExpression" ||
      current.type === "TSNonNullExpression")
  ) {
    current = current.expression ?? current.argument;
  }
  return current;
}

function isJsonParse(node) {
  const current = unwrap(node);
  return (
    current?.type === "CallExpression" &&
    current.callee?.type === "MemberExpression" &&
    current.callee.object?.type === "Identifier" &&
    current.callee.object.name === "JSON" &&
    current.callee.property?.type === "Identifier" &&
    current.callee.property.name === "parse"
  );
}

function isResponseJson(node) {
  const current = unwrap(node);
  if (current?.type !== "CallExpression") {
    return false;
  }
  const callee = current.callee;
  return (
    callee?.type === "MemberExpression" &&
    callee.property?.type === "Identifier" &&
    callee.property.name === "json"
  );
}

function calleeName(node) {
  if (node?.type === "Identifier") {
    return node.name;
  }
  if (
    node?.type === "MemberExpression" &&
    node.property?.type === "Identifier"
  ) {
    return node.property.name;
  }
  return null;
}

function isSchemaParseCall(node) {
  if (node?.type !== "CallExpression") {
    return false;
  }
  const name = calleeName(node.callee);
  return (
    name === "parse" || name === "safeParse" || name === "parseWireMessage"
  );
}

function enclosingFunction(node) {
  let current = node.parent;
  while (current) {
    if (
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    ) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

function walk(node, visit) {
  if (node == null || typeof node !== "object") {
    return;
  }
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === "parent" || key === "loc" || key === "range") {
      continue;
    }
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child.type === "string") {
          walk(child, visit);
        }
      }
    } else if (value && typeof value.type === "string") {
      walk(value, visit);
    }
  }
}

function assignedName(node) {
  let current = node.parent;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "AwaitExpression" ||
      current.type === "ChainExpression")
  ) {
    current = current.parent;
  }
  if (
    current?.type === "VariableDeclarator" &&
    current.id.type === "Identifier"
  ) {
    return current.id.name;
  }
  if (
    current?.type === "AssignmentExpression" &&
    current.left.type === "Identifier"
  ) {
    return current.left.name;
  }
  return null;
}

function valueIsParsed(fn, name) {
  let parsed = false;
  walk(fn.body ?? fn, (node) => {
    if (!isSchemaParseCall(node)) {
      return;
    }
    for (const arg of node.arguments) {
      const current = unwrap(arg);
      if (current?.type === "Identifier" && current.name === name) {
        parsed = true;
      }
    }
  });
  return parsed;
}

function immediatelyParsed(node) {
  let current = node.parent;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "AwaitExpression" ||
      current.type === "ChainExpression")
  ) {
    current = current.parent;
  }
  if (current?.type === "CallExpression" && isSchemaParseCall(current)) {
    return current.arguments.some((arg) => {
      let value = arg;
      while (
        value &&
        (value.type === "AwaitExpression" ||
          value.type === "TSAsExpression" ||
          value.type === "ChainExpression")
      ) {
        value = value.argument ?? value.expression;
      }
      return value === node || unwrap(value) === unwrap(node);
    });
  }
  return false;
}

/** @type {import("eslint").Rule.RuleModule} */
const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require parseWireMessage or a protocol schema after JSON.parse or response.json on the live path.",
    },
    schema: [],
    messages: {
      unparsed:
        "Parse this JSON with parseWireMessage or a protocol schema before using it.",
    },
  },
  create(context) {
    const filename = context.filename ?? context.getFilename();
    if (!inScope(filename)) {
      return {};
    }

    function check(node) {
      if (immediatelyParsed(node)) {
        return;
      }
      const name = assignedName(node);
      const fn = enclosingFunction(node);
      if (name && fn && valueIsParsed(fn, name)) {
        return;
      }
      context.report({ node, messageId: "unparsed" });
    }

    return {
      CallExpression(node) {
        if (isJsonParse(node) || isResponseJson(node)) {
          check(node);
        }
      },
    };
  },
};

export default rule;
