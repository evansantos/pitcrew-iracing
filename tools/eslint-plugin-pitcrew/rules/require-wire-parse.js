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
    /\.test\.(ts|tsx|mts|cts)$/.test(name) ||
    name.endsWith("test-fixtures.ts") ||
    name.endsWith("test-fixtures.mts")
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

function memberName(node) {
  if (node?.type !== "MemberExpression") {
    return null;
  }
  if (!node.computed && node.property?.type === "Identifier") {
    return node.property.name;
  }
  if (node.computed && node.property?.type === "Literal") {
    return node.property.value;
  }
  return null;
}

function isJsonObject(node) {
  const current = unwrap(node);
  if (current?.type === "Identifier" && current.name === "JSON") {
    return true;
  }
  return (
    current?.type === "MemberExpression" &&
    current.object?.type === "Identifier" &&
    current.object.name === "globalThis" &&
    memberName(current) === "JSON"
  );
}

function isJsonMethod(node, method) {
  const current = unwrap(node);
  return (
    current?.type === "CallExpression" &&
    current.callee?.type === "MemberExpression" &&
    isJsonObject(current.callee.object) &&
    memberName(current.callee) === method
  );
}

function isJsonParse(node) {
  return isJsonMethod(node, "parse");
}

function isJsonClone(node) {
  const current = unwrap(node);
  return (
    isJsonParse(current) &&
    current.arguments[0] &&
    isJsonMethod(current.arguments[0], "stringify")
  );
}

function isResponseJson(node) {
  const current = unwrap(node);
  if (current?.type !== "CallExpression") {
    return false;
  }
  return memberName(current.callee) === "json";
}

function calleeName(node) {
  if (node?.type === "Identifier") {
    return node.name;
  }
  if (node?.type === "MemberExpression") {
    return memberName(node);
  }
  return null;
}

function schemaObjectName(node) {
  if (node?.type !== "MemberExpression") {
    return null;
  }
  if (node.object?.type === "Identifier") {
    return node.object.name;
  }
  return null;
}

function isSchemaParseCall(node) {
  if (node?.type !== "CallExpression") {
    return false;
  }
  const name = calleeName(node.callee);
  if (name === "parseWireMessage") {
    return true;
  }
  if (name !== "parse" && name !== "safeParse" && name !== "safeParseAsync") {
    return false;
  }
  const objectName = schemaObjectName(node.callee);
  return objectName === "schema" || objectName?.endsWith("Schema") === true;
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

function thenCallbackParses(node) {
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
    current?.type !== "MemberExpression" ||
    memberName(current) !== "then" ||
    current.parent?.type !== "CallExpression"
  ) {
    return false;
  }
  const callback = current.parent.arguments[0];
  if (
    callback?.type !== "ArrowFunctionExpression" &&
    callback?.type !== "FunctionExpression"
  ) {
    return false;
  }
  const param = callback.params[0];
  if (param?.type !== "Identifier") {
    return false;
  }
  return valueIsParsed(callback, param.name);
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
      if (isJsonClone(node)) {
        return;
      }
      if (immediatelyParsed(node) || thenCallbackParses(node)) {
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
