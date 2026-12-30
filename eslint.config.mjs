import tsParser from "@typescript-eslint/parser";
import pitcrew from "./tools/eslint-plugin-pitcrew/index.js";

export default [
  {
    ignores: [
      "**/dist/**",
      "**/.next/**",
      "**/node_modules/**",
      "**/coverage/**",
      ".claude/**",
    ],
  },
  {
    files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2023,
      sourceType: "module",
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      pitcrew,
    },
    rules: {
      "pitcrew/guard-car-idx-slot": "error",
      "pitcrew/no-web-strategy-math": "error",
      "pitcrew/require-wire-parse": "error",
    },
  },
];
