/**
 * Per-car SDK arrays use -1 for an empty slot, and a missing index is
 * undefined under noUncheckedIndexedAccess. Using a slot as a distance,
 * lap time, or lap count without rejecting those sentinels is the #43 bug.
 */

const SLOT_ARRAYS = new Set([
  "CarIdxLapDistPct",
  "CarIdxLastLapTime",
  "CarIdxLapCompleted",
]);

const GUARD_CALLEES = new Set(["validLapDist", "acceptedWrap"]);

const FLIPPED = {
  "<": ">",
  ">": "<",
  "<=": ">=",
  ">=": "<=",
  "===": "===",
  "!==": "!==",
  "==": "==",
  "!=": "!=",
};

function propertyName(node) {
  if (node == null) {
    return null;
  }
  if (node.type === "Identifier") {
    return node.name;
  }
  if (node.type === "Literal") {
    return node.value;
  }
  return null;
}

function unwrap(node) {
  let current = node;
  while (
    current &&
    (current.type === "ChainExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSSatisfiesExpression")
  ) {
    current = current.expression;
  }
  return current;
}

function resolveVariable(sourceCode, identifier) {
  let scope = sourceCode.getScope(identifier);
  while (scope) {
    const variable =
      scope.set?.get(identifier.name) ??
      scope.variables.find((item) => item.name === identifier.name);
    if (variable) {
      return variable;
    }
    scope = scope.upper;
  }
  return null;
}

function isSlotArrayExpression(sourceCode, node, visited = new Set()) {
  const current = unwrap(node);
  if (current == null) {
    return false;
  }
  if (current.type === "Identifier") {
    return (
      aliasIsSlotArray(sourceCode, current, visited) ||
      (resolveVariable(sourceCode, current) == null &&
        SLOT_ARRAYS.has(current.name))
    );
  }
  if (current.type === "MemberExpression") {
    if (current.computed && current.property.type !== "Literal") {
      return false;
    }
    return SLOT_ARRAYS.has(propertyName(current.property));
  }
  return false;
}

function isSlotIndexRead(sourceCode, node) {
  const current = unwrap(node);
  if (
    current?.type === "MemberExpression" &&
    current.computed &&
    isSlotArrayExpression(sourceCode, current.object)
  ) {
    return true;
  }
  return isSlotAtCall(sourceCode, current);
}

function isSlotAtCall(sourceCode, node) {
  const current = unwrap(node);
  if (current?.type !== "CallExpression") {
    return false;
  }
  const callee = unwrap(current.callee);
  return (
    callee?.type === "MemberExpression" &&
    propertyName(callee.property) === "at" &&
    isSlotArrayExpression(sourceCode, callee.object)
  );
}

function isTestFile(filename) {
  return (
    /\.test\.(ts|tsx|mts|cts)$/.test(filename) ||
    filename.endsWith("test-fixtures.ts") ||
    filename.endsWith("test-fixtures.mts")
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

function enclosingScope(node) {
  return enclosingFunction(node) ?? node;
}

function isUndefinedCheck(node, target) {
  const current = unwrap(node);
  if (current == null || current.type !== "BinaryExpression") {
    return false;
  }
  if (!["===", "!==", "==", "!="].includes(current.operator)) {
    return false;
  }
  const left = unwrap(current.left);
  const right = unwrap(current.right);
  const leftIsTarget = left === target || sameNode(left, target);
  const rightIsTarget = right === target || sameNode(right, target);
  const other = leftIsTarget ? right : rightIsTarget ? left : null;
  return other?.type === "Identifier" && other.name === "undefined";
}

function sameNode(a, b) {
  return (
    a != null &&
    b != null &&
    a.range?.[0] === b.range?.[0] &&
    a.range?.[1] === b.range?.[1]
  );
}

function numericLiteral(node) {
  const current = unwrap(node);
  if (current?.type === "Literal" && typeof current.value === "number") {
    return current.value;
  }
  if (
    current?.type === "UnaryExpression" &&
    current.operator === "-" &&
    current.argument.type === "Literal" &&
    typeof current.argument.value === "number"
  ) {
    return -current.argument.value;
  }
  return null;
}

function comparisonAgainst(node, target) {
  const current = unwrap(node);
  if (current == null || current.type !== "BinaryExpression") {
    return null;
  }
  if (FLIPPED[current.operator] == null) {
    return null;
  }
  const left = unwrap(current.left);
  const right = unwrap(current.right);
  const leftIsTarget = sameNode(left, target);
  const rightIsTarget = sameNode(right, target);
  if (!leftIsTarget && !rightIsTarget) {
    return null;
  }
  const literal = numericLiteral(leftIsTarget ? right : left);
  if (literal == null) {
    return null;
  }
  return {
    operator: leftIsTarget ? current.operator : FLIPPED[current.operator],
    literal,
  };
}

/**
 * True when the comparison can reject the -1 empty slot. An upper bound
 * such as `dist > 1` or `dist <= 1` does not: -1 still satisfies it or
 * falls through an early return that only checks the top of the range.
 */
function excludesEmptySlot(node, target) {
  const comparison = comparisonAgainst(node, target);
  if (comparison == null) {
    return false;
  }
  const { operator, literal } = comparison;
  if (literal === -1) {
    return ["===", "!==", "==", "!=", "<=", ">"].includes(operator);
  }
  if (literal > 0) {
    return false;
  }
  if (literal === 0) {
    return ["<", "<=", ">", ">="].includes(operator);
  }
  // Thresholds in (-1, 0] still reject -1. Values <= -1 do not: an early
  // return on `dist < -2` or `dist < -1` lets the empty slot through.
  if (literal > -1 && literal <= 0) {
    return ["<", "<=", ">", ">="].includes(operator);
  }
  return false;
}

function isGuardCall(node, target) {
  const current = unwrap(node);
  if (current == null || current.type !== "CallExpression") {
    return false;
  }
  const callee = unwrap(current.callee);
  if (callee?.type !== "Identifier" || !GUARD_CALLEES.has(callee.name)) {
    return false;
  }
  return current.arguments.some((arg) => sameNode(unwrap(arg), target));
}

function walk(node, visit) {
  if (node == null || typeof node !== "object") {
    return;
  }
  visit(node);
  for (const key of Object.keys(node)) {
    if (
      key === "parent" ||
      key === "loc" ||
      key === "range" ||
      key === "tokens" ||
      key === "comments"
    ) {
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

function identifierGuarded(scope, name) {
  let guarded = false;
  walk(scope.body ?? scope, (node) => {
    if (guarded) {
      return;
    }
    if (node.type === "Identifier" && node.name === name) {
      const parent = node.parent;
      if (excludesEmptySlot(parent, node) || isGuardCall(parent, node)) {
        guarded = true;
      }
    }
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      if (callee?.type === "Identifier" && GUARD_CALLEES.has(callee.name)) {
        if (
          node.arguments.some(
            (arg) =>
              unwrap(arg)?.type === "Identifier" && unwrap(arg).name === name,
          )
        ) {
          guarded = true;
        }
      }
    }
  });
  return guarded;
}

function identifierUsedAsValue(scope, name, declId) {
  let used = false;
  walk(scope.body ?? scope, (node) => {
    if (used) {
      return;
    }
    if (node.type !== "Identifier" || node.name !== name) {
      return;
    }
    if (sameNode(node, declId)) {
      return;
    }
    const parent = node.parent;
    if (
      isUndefinedCheck(parent, node) ||
      excludesEmptySlot(parent, node) ||
      isGuardCall(parent, node)
    ) {
      return;
    }
    if (
      parent?.type === "CallExpression" &&
      parent.callee?.type === "MemberExpression" &&
      parent.callee.object?.name === "Number" &&
      parent.callee.property?.name === "isFinite" &&
      parent.arguments.includes(node)
    ) {
      return;
    }
    used = true;
  });
  return used;
}

function assignedName(readNode) {
  let current = readNode.parent;
  while (
    current &&
    (current.type === "ChainExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSSatisfiesExpression")
  ) {
    current = current.parent;
  }
  if (
    current?.type === "VariableDeclarator" &&
    current.id.type === "Identifier"
  ) {
    return current.id;
  }
  if (
    current?.type === "AssignmentExpression" &&
    current.left.type === "Identifier"
  ) {
    return current.left;
  }
  return null;
}

function callbackParam(sourceCode, node, methods) {
  const fn = node;
  if (
    fn.type !== "ArrowFunctionExpression" &&
    fn.type !== "FunctionExpression"
  ) {
    return null;
  }
  const call = fn.parent;
  if (call?.type !== "CallExpression" || call.arguments[0] !== fn) {
    return null;
  }
  const callee = unwrap(call.callee);
  if (
    callee?.type !== "MemberExpression" ||
    !methods.has(propertyName(callee.property))
  ) {
    return null;
  }
  if (!isSlotArrayExpression(sourceCode, callee.object)) {
    return null;
  }
  const param = fn.params[0];
  if (param?.type === "Identifier") {
    return param;
  }
  return null;
}

function aliasIsSlotArray(sourceCode, node, visited = new Set()) {
  const current = unwrap(node);
  if (current?.type !== "Identifier") {
    return false;
  }
  const variable = resolveVariable(sourceCode, current);
  if (variable == null || visited.has(variable)) {
    return false;
  }
  visited.add(variable);
  for (const def of variable.defs) {
    const declarator = def.node;
    if (declarator?.type !== "VariableDeclarator") {
      continue;
    }
    if (
      declarator.id.type === "Identifier" &&
      isSlotArrayExpression(sourceCode, declarator.init, visited)
    ) {
      return true;
    }
    if (declarator.id.type === "ObjectPattern") {
      for (const prop of declarator.id.properties) {
        if (
          prop.type === "Property" &&
          SLOT_ARRAYS.has(propertyName(prop.key)) &&
          prop.value.type === "Identifier" &&
          prop.value.name === current.name
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function forOfParam(sourceCode, node) {
  if (node.type !== "ForOfStatement") {
    return null;
  }
  if (!isSlotArrayExpression(sourceCode, node.right)) {
    return null;
  }
  if (node.left.type === "Identifier") {
    return node.left;
  }
  if (
    node.left.type === "VariableDeclaration" &&
    node.left.declarations[0]?.id.type === "Identifier"
  ) {
    return node.left.declarations[0].id;
  }
  return null;
}

/** @type {import("eslint").Rule.RuleModule} */
const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require a missing-index or -1 guard before using a per-car CarIdx slot as a value.",
    },
    schema: [],
    messages: {
      unguarded:
        "Guard this {{array}} slot for a missing index and the -1 empty-slot sentinel before using it as a value.",
    },
  },
  create(context) {
    const filename = context.filename ?? context.getFilename();
    if (isTestFile(filename)) {
      return {};
    }
    const sourceCode = context.sourceCode;

    function report(node, arrayName) {
      context.report({
        node,
        messageId: "unguarded",
        data: { array: arrayName },
      });
    }

    function arrayNameOf(node) {
      const current = unwrap(node);
      if (current?.type === "MemberExpression" && current.computed) {
        const obj = unwrap(current.object);
        if (obj?.type === "Identifier") {
          return obj.name;
        }
        if (obj?.type === "MemberExpression") {
          return propertyName(obj.property) ?? "CarIdx";
        }
      }
      if (current?.type === "CallExpression") {
        const callee = unwrap(current.callee);
        if (callee?.type === "MemberExpression") {
          const obj = unwrap(callee.object);
          if (obj?.type === "Identifier") {
            return obj.name;
          }
          if (obj?.type === "MemberExpression") {
            return propertyName(obj.property) ?? "CarIdx";
          }
        }
      }
      return "CarIdx";
    }

    function checkRead(node) {
      const parent =
        node.parent?.type === "ChainExpression"
          ? node.parent.parent
          : node.parent;
      const subject =
        node.parent?.type === "ChainExpression" ? node.parent : node;
      if (isUndefinedCheck(parent, subject) || isUndefinedCheck(parent, node)) {
        return;
      }
      if (
        excludesEmptySlot(parent, subject) ||
        excludesEmptySlot(parent, node)
      ) {
        return;
      }
      if (isGuardCall(parent, subject) || isGuardCall(parent, node)) {
        return;
      }
      const declared = assignedName(node);
      const scope = enclosingScope(node);
      if (declared && scope) {
        if (!identifierUsedAsValue(scope, declared.name, declared)) {
          return;
        }
        if (identifierGuarded(scope, declared.name)) {
          return;
        }
        report(node, arrayNameOf(node));
        return;
      }
      report(node, arrayNameOf(node));
    }

    function checkBoundParam(param, scope) {
      if (param == null) {
        return;
      }
      if (!identifierUsedAsValue(scope, param.name, param)) {
        return;
      }
      if (identifierGuarded(scope, param.name)) {
        return;
      }
      report(param, "CarIdx");
    }

    return {
      MemberExpression(node) {
        if (isSlotIndexRead(sourceCode, node)) {
          checkRead(node);
        }
      },
      CallExpression(node) {
        if (isSlotAtCall(sourceCode, node)) {
          checkRead(node);
        }
      },
      ArrowFunctionExpression(node) {
        checkBoundParam(
          callbackParam(sourceCode, node, new Set(["map", "forEach"])),
          node,
        );
      },
      FunctionExpression(node) {
        checkBoundParam(
          callbackParam(sourceCode, node, new Set(["map", "forEach"])),
          node,
        );
      },
      ForOfStatement(node) {
        checkBoundParam(forOfParam(sourceCode, node), enclosingScope(node));
      },
    };
  },
};

export default rule;
