import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { RuleTester } from "eslint";

const require = createRequire(import.meta.url);
const tsParser = require("@typescript-eslint/parser");

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

export function createTester() {
  return new RuleTester({
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2023,
      sourceType: "module",
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
  });
}
