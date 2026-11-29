import js from "@eslint/js";
import globals from "globals";

// Lints @aaqu/fromcubes-db only (`npm run lint`). The other packages predate
// the linter; widen `DB` to a list when one of them is brought under it.
const DB = "packages/fromcubes-db";

export default [
  { ignores: ["**/node_modules/**", "**/coverage/**", `${DB}/.playground/**`] },
  { ...js.configs.recommended, files: [`${DB}/**/*.js`, `${DB}/**/*.mjs`] },
  {
    files: [`${DB}/**/*.js`],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "commonjs",
      globals: { ...globals.node },
    },
    rules: {
      eqeqeq: ["error", "always"],
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "prefer-const": "error",
      "no-restricted-syntax": [
        "error",
        {
          // The whole point of this package is that SQL text never carries data.
          // Building a statement with `+` or a template literal defeats it.
          selector: 'BinaryExpression[operator="+"] > Identifier[name=/^(sql|query|statement)$/i]',
          message: "Never concatenate SQL. Use named placeholders (:name) and bind values as parameters.",
        },
      ],
    },
  },
  {
    // The SQL Editor runs in Node-RED's editor page, beside its globals.
    files: [`${DB}/nodes/editor/**/*.js`],
    languageOptions: {
      sourceType: "script",
      globals: { ...globals.browser, RED: "readonly", $: "readonly", monaco: "readonly" },
    },
    rules: { "no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none" }] },
  },
  {
    files: [`${DB}/tests/**/*.js`, `${DB}/tools/**/*.mjs`],
    languageOptions: {
      sourceType: "module",
      ecmaVersion: 2023,
      globals: { ...globals.node },
    },
    rules: { "no-restricted-syntax": "off" },
  },
];
