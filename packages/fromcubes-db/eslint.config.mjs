import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/**', 'coverage/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      eqeqeq: ['error', 'always'],
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'prefer-const': 'error',
      'no-restricted-syntax': [
        'error',
        {
          // The whole point of this package is that SQL text never carries data.
          // Building a statement with `+` or a template literal defeats it.
          selector: 'BinaryExpression[operator="+"] > Identifier[name=/^(sql|query|statement)$/i]',
          message:
            'Never concatenate SQL. Use named placeholders (:name) and bind values as parameters.',
        },
      ],
    },
  },
  {
    files: ['test/**/*.js', '*.mjs', 'tools/**/*.mjs'],
    languageOptions: {
      sourceType: 'module',
      ecmaVersion: 2023,
      globals: { ...globals.node },
    },
    rules: { 'no-restricted-syntax': 'off' },
  },
];
