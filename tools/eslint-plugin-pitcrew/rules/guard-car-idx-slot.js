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
      current.type === "ParenthesizedExpression" ||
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

function isNumericComparison(node, target) {
  return comparisonAgainst(node, target) != null;
}

function comparisonAgainstName(node, name) {
  const current = unwrap(node);
  if (current == null || current.type !== "BinaryExpression") {
    return null;
  }
  if (FLIPPED[current.operator] == null) {
    return null;
  }
  const left = unwrap(current.left);
  const right = unwrap(current.right);
  const leftIsTarget = left?.type === "Identifier" && left.name === name;
  const rightIsTarget = right?.type === "Identifier" && right.name === name;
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

function comparisonHolds(operator, value, literal) {
  switch (operator) {
    case "<":
      return value < literal;
    case ">":
      return value > literal;
    case "<=":
      return value <= literal;
    case ">=":
      return value >= literal;
    case "===":
    case "==":
      return value === literal;
    case "!==":
    case "!=":
      return value !== literal;
    default:
      return false;
  }
}

function comparisonImpliesNotSentinel(operator, literal, polarity) {
  const sentinelHolds = comparisonHolds(operator, -1, literal);
  return polarity ? !sentinelHolds : sentinelHolds;
}

function isGuardCallNamed(node, name) {
  const current = unwrap(node);
  if (current == null || current.type !== "CallExpression") {
    return false;
  }
  const callee = unwrap(current.callee);
  if (callee?.type !== "Identifier" || !GUARD_CALLEES.has(callee.name)) {
    return false;
  }
  return current.arguments.some((arg) => {
    const value = unwrap(arg);
    return value?.type === "Identifier" && value.name === name;
  });
}

/**
 * True when knowing `expr` is `polarity` implies the named slot is not -1.
 * Negation flips polarity. `&&` true needs any excluding conjunct; `&&`
 * false needs every negated conjunct to exclude. `||` true needs every
 * disjunct to exclude; `||` false needs any disjunct's falsity to exclude.
 * Unknown sub-expressions do not exclude.
 */
function impliesNotSentinel(expr, name, polarity) {
  const current = unwrap(expr);
  if (current == null) {
    return false;
  }
  if (current.type === "UnaryExpression" && current.operator === "!") {
    return impliesNotSentinel(current.argument, name, !polarity);
  }
  if (current.type === "LogicalExpression") {
    if (current.operator === "&&") {
      if (polarity) {
        return (
          impliesNotSentinel(current.left, name, true) ||
          impliesNotSentinel(current.right, name, true)
        );
      }
      return (
        impliesNotSentinel(current.left, name, false) &&
        impliesNotSentinel(current.right, name, false)
      );
    }
    if (current.operator === "||") {
      if (polarity) {
        return (
          impliesNotSentinel(current.left, name, true) &&
          impliesNotSentinel(current.right, name, true)
        );
      }
      return (
        impliesNotSentinel(current.left, name, false) ||
        impliesNotSentinel(current.right, name, false)
      );
    }
  }
  if (isGuardCallNamed(current, name)) {
    return polarity === true;
  }
  const comparison = comparisonAgainstName(current, name);
  if (comparison != null) {
    return comparisonImpliesNotSentinel(
      comparison.operator,
      comparison.literal,
      polarity,
    );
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

function isInside(node, ancestor) {
  let current = node;
  while (current) {
    if (current === ancestor) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function statementAlwaysExits(node) {
  if (node == null) {
    return false;
  }
  if (
    node.type === "ReturnStatement" ||
    node.type === "ThrowStatement" ||
    node.type === "ContinueStatement" ||
    node.type === "BreakStatement"
  ) {
    return true;
  }
  if (node.type === "BlockStatement") {
    return (
      node.body.length > 0 &&
      statementAlwaysExits(node.body[node.body.length - 1])
    );
  }
  if (node.type === "IfStatement") {
    return (
      statementAlwaysExits(node.consequent) &&
      statementAlwaysExits(node.alternate)
    );
  }
  return false;
}

function useIsGuarded(use, name) {
  let child = use;
  let node = use.parent;
  while (node) {
    if (isGuardCall(node, use)) {
      return true;
    }
    if (node.type === "IfStatement") {
      if (
        isInside(child, node.consequent) &&
        impliesNotSentinel(node.test, name, true)
      ) {
        return true;
      }
      if (
        node.alternate &&
        isInside(child, node.alternate) &&
        impliesNotSentinel(node.test, name, false)
      ) {
        return true;
      }
    }
    if (node.type === "ConditionalExpression") {
      if (
        isInside(child, node.consequent) &&
        impliesNotSentinel(node.test, name, true)
      ) {
        return true;
      }
      if (
        isInside(child, node.alternate) &&
        impliesNotSentinel(node.test, name, false)
      ) {
        return true;
      }
    }
    if (
      node.type === "LogicalExpression" &&
      node.operator === "&&" &&
      isInside(child, node.right) &&
      impliesNotSentinel(node.left, name, true)
    ) {
      return true;
    }
    if (
      node.type === "LogicalExpression" &&
      node.operator === "||" &&
      isInside(child, node.right) &&
      impliesNotSentinel(node.left, name, false)
    ) {
      return true;
    }
    if (node.type === "BlockStatement" || node.type === "Program") {
      const index = node.body.findIndex(
        (stmt) => stmt === child || isInside(use, stmt),
      );
      for (let i = 0; i < index; i += 1) {
        const stmt = node.body[i];
        if (
          stmt.type === "IfStatement" &&
          stmt.alternate == null &&
          statementAlwaysExits(stmt.consequent) &&
          impliesNotSentinel(stmt.test, name, false)
        ) {
          return true;
        }
      }
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      break;
    }
    child = node;
    node = node.parent;
  }
  return false;
}

function identifierUsesGuarded(scope, name, declId) {
  let guarded = true;
  walk(scope.body ?? scope, (node) => {
    if (!guarded) {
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
      isNumericComparison(parent, node) ||
      isGuardCall(parent, node)
    ) {
      return;
    }
    if (
      parent?.type === "CallExpression" &&
      parent.callee?.type === "MemberExpression" &&
      parent.callee.object?.name === "Number" &&
      (parent.callee.property?.name === "isFinite" ||
        parent.callee.property?.name === "isInteger") &&
      parent.arguments.includes(node)
    ) {
      return;
    }
    if (!useIsGuarded(node, name)) {
      guarded = false;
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
      isNumericComparison(parent, node) ||
      isGuardCall(parent, node)
    ) {
      return;
    }
    if (
      parent?.type === "CallExpression" &&
      parent.callee?.type === "MemberExpression" &&
      parent.callee.object?.name === "Number" &&
      (parent.callee.property?.name === "isFinite" ||
        parent.callee.property?.name === "isInteger") &&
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

function bindingIdentifier(node) {
  const current = unwrap(node);
  if (current?.type === "Identifier") {
    return current;
  }
  if (current?.type === "AssignmentPattern") {
    return bindingIdentifier(current.left);
  }
  if (current?.type === "RestElement") {
    return bindingIdentifier(current.argument);
  }
  return null;
}

function patternBindsSlotArray(pattern, name) {
  if (pattern == null) {
    return false;
  }
  if (pattern.type === "AssignmentPattern") {
    return patternBindsSlotArray(pattern.left, name);
  }
  if (pattern.type === "RestElement") {
    return patternBindsSlotArray(pattern.argument, name);
  }
  if (pattern.type === "ObjectPattern") {
    for (const prop of pattern.properties) {
      if (prop.type === "RestElement") {
        if (patternBindsSlotArray(prop.argument, name)) {
          return true;
        }
        continue;
      }
      if (prop.type !== "Property") {
        continue;
      }
      const bound = bindingIdentifier(prop.value);
      if (SLOT_ARRAYS.has(propertyName(prop.key)) && bound?.name === name) {
        return true;
      }
      if (patternBindsSlotArray(prop.value, name)) {
        return true;
      }
    }
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      if (patternBindsSlotArray(element, name)) {
        return true;
      }
    }
  }
  return false;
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
    if (def.type === "Parameter") {
      if (
        def.name?.type === "Identifier" &&
        def.name.name === current.name &&
        SLOT_ARRAYS.has(def.name.name)
      ) {
        return true;
      }
      for (const param of def.node?.params ?? []) {
        if (patternBindsSlotArray(param, current.name)) {
          return true;
        }
      }
      continue;
    }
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
    if (patternBindsSlotArray(declarator.id, current.name)) {
      return true;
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
        isNumericComparison(parent, subject) ||
        isNumericComparison(parent, node)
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
        if (identifierUsesGuarded(scope, declared.name, declared)) {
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
      if (identifierUsesGuarded(scope, param.name, param)) {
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
