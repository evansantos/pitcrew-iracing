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

function isSlotArrayExpression(node) {
  const current = unwrap(node);
  if (current == null) {
    return false;
  }
  if (current.type === "Identifier") {
    return SLOT_ARRAYS.has(current.name);
  }
  if (current.type === "MemberExpression" && !current.computed) {
    return SLOT_ARRAYS.has(propertyName(current.property));
  }
  return false;
}

function isSlotRead(node) {
  const current = unwrap(node);
  if (
    current == null ||
    current.type !== "MemberExpression" ||
    !current.computed
  ) {
    return false;
  }
  return isSlotArrayExpression(current.object);
}

function isTestFile(filename) {
  return (
    filename.endsWith(".test.ts") ||
    filename.endsWith(".test.tsx") ||
    filename.endsWith("test-fixtures.ts")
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

function isSentinelLiteral(node) {
  const current = unwrap(node);
  if (
    current?.type === "Literal" &&
    (current.value === -1 || current.value === 0 || current.value === 1)
  ) {
    return true;
  }
  if (
    current?.type === "UnaryExpression" &&
    current.operator === "-" &&
    current.argument.type === "Literal" &&
    current.argument.value === 1
  ) {
    return true;
  }
  return false;
}

function isSentinelComparison(node, target) {
  const current = unwrap(node);
  if (current == null || current.type !== "BinaryExpression") {
    return false;
  }
  const ops = new Set(["===", "!==", "==", "!=", "<", ">", "<=", ">="]);
  if (!ops.has(current.operator)) {
    return false;
  }
  const left = unwrap(current.left);
  const right = unwrap(current.right);
  const leftIsTarget = sameNode(left, target);
  const rightIsTarget = sameNode(right, target);
  if (!leftIsTarget && !rightIsTarget) {
    return false;
  }
  const other = leftIsTarget ? right : left;
  return isSentinelLiteral(other);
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

function identifierGuarded(fn, name) {
  let guarded = false;
  walk(fn.body ?? fn, (node) => {
    if (guarded) {
      return;
    }
    if (node.type === "Identifier" && node.name === name) {
      const parent = node.parent;
      if (
        isUndefinedCheck(parent, node) ||
        isSentinelComparison(parent, node) ||
        isGuardCall(parent, node)
      ) {
        if (isSentinelComparison(parent, node) || isGuardCall(parent, node)) {
          guarded = true;
        }
      }
      // Number.isFinite(name) alone is not a sentinel guard.
      if (
        parent?.type === "CallExpression" &&
        parent.callee?.type === "MemberExpression" &&
        parent.callee.object?.name === "Number" &&
        parent.callee.property?.name === "isFinite"
      ) {
        return;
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

function identifierUsedAsValue(fn, name, declId) {
  let used = false;
  walk(fn.body ?? fn, (node) => {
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
      isSentinelComparison(parent, node) ||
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
    if (parent?.type === "UnaryExpression" && parent.operator === "!") {
      // !Number.isFinite is handled above; bare !dist is a value use.
    }
    used = true;
  });
  return used;
}

function assignedName(readNode) {
  let current = readNode.parent;
  if (current?.type === "ChainExpression") {
    current = current.parent;
  }
  if (
    current?.type === "VariableDeclarator" &&
    current.id.type === "Identifier"
  ) {
    return current.id;
  }
  return null;
}

function mapCallbackParam(node) {
  // dists.map((dist) => ...) where dists is a slot array or came from one.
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
    propertyName(callee.property) !== "map"
  ) {
    return null;
  }
  if (
    !isSlotArrayExpression(callee.object) &&
    !aliasIsSlotArray(callee.object)
  ) {
    return null;
  }
  const param = fn.params[0];
  if (param?.type === "Identifier") {
    return param;
  }
  return null;
}

function aliasIsSlotArray(node) {
  const current = unwrap(node);
  if (current?.type !== "Identifier") {
    return false;
  }
  const fn = enclosingFunction(current);
  if (fn == null) {
    return false;
  }
  let found = false;
  walk(fn.body ?? fn, (child) => {
    if (
      child.type === "VariableDeclarator" &&
      child.id.type === "Identifier" &&
      child.id.name === current.name &&
      isSlotArrayExpression(child.init)
    ) {
      found = true;
    }
  });
  return found;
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
      return "CarIdx";
    }

    return {
      MemberExpression(node) {
        if (!isSlotRead(node)) {
          return;
        }
        const parent =
          node.parent?.type === "ChainExpression"
            ? node.parent.parent
            : node.parent;
        const subject =
          node.parent?.type === "ChainExpression" ? node.parent : node;
        if (
          isUndefinedCheck(parent, subject) ||
          isUndefinedCheck(parent, node)
        ) {
          return;
        }
        if (
          isSentinelComparison(parent, subject) ||
          isSentinelComparison(parent, node)
        ) {
          return;
        }
        if (isGuardCall(parent, subject) || isGuardCall(parent, node)) {
          return;
        }
        const declared = assignedName(node);
        const fn = enclosingFunction(node);
        if (declared && fn) {
          if (!identifierUsedAsValue(fn, declared.name, declared)) {
            return;
          }
          if (identifierGuarded(fn, declared.name)) {
            return;
          }
          report(node, arrayNameOf(node));
          return;
        }
        report(node, arrayNameOf(node));
      },
      ArrowFunctionExpression(node) {
        checkMapParam(node);
      },
      FunctionExpression(node) {
        checkMapParam(node);
      },
    };

    function checkMapParam(node) {
      const param = mapCallbackParam(node);
      if (param == null) {
        return;
      }
      if (!identifierUsedAsValue(node, param.name, param)) {
        return;
      }
      if (identifierGuarded(node, param.name)) {
        return;
      }
      report(param, "CarIdx");
    }
  },
};

export default rule;
