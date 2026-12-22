// Lints the package sources, their tests and the repo scripts.
//
// - typescript-eslint's type-checked rules, so a promise nobody awaits (a job
//   that was never enqueued, a worker that was never closed) fails lint
//   instead of failing silently in production. Type information comes from
//   each package's tsconfig through `projectService`; never run this with
//   `--cache`, because the cache does not notice when an imported function's
//   type changes.
// - The noctcore plugins that fit a TypeScript library: code quality, async
//   safety, security, observability, contracts and monorepo boundaries.
// - Blank lines between logical steps (`@stylistic/padding-line-between-statements`)
//   so a function reads as a sequence of steps, not a wall of statements.
//   Formatting itself is Prettier's job (`bun run format`).
import js from '@eslint/js';
import asyncSafety from '@noctcore/eslint-plugin-async-safety';
import codeQuality from '@noctcore/eslint-plugin-code-quality';
import contracts from '@noctcore/eslint-plugin-contracts';
import monorepo from '@noctcore/eslint-plugin-monorepo';
import observability from '@noctcore/eslint-plugin-observability';
import security from '@noctcore/eslint-plugin-security';
import stylistic from '@stylistic/eslint-plugin';
import tseslint from 'typescript-eslint';

const TS = ['**/*.ts'];
const TESTS = ['**/tests/**/*.ts'];
const SCRIPTS = ['scripts/**/*.ts', 'packages/*/scripts/**/*.ts', '**/*.config.ts'];

// The statement kinds `padding-line-between-statements` treats as one step.
const DECLARATIONS = ['const', 'let', 'var'];
const MULTILINE = [
  'multiline-block-like',
  'multiline-expression',
  'multiline-const',
  'multiline-let',
  'multiline-var',
];

const padding = [
  // A return is the result of the steps above it, so it stands apart.
  { blankLine: 'always', prev: '*', next: 'return' },
  // Declarations are gathered first, then used.
  { blankLine: 'always', prev: DECLARATIONS, next: '*' },
  { blankLine: 'any', prev: DECLARATIONS, next: DECLARATIONS },
  // A guard is set apart from the work around it, but a run of one-line
  // guards reads as one checklist.
  { blankLine: 'always', prev: '*', next: 'if' },
  { blankLine: 'always', prev: 'if', next: '*' },
  { blankLine: 'any', prev: 'if', next: 'if' },
  // Anything spanning several lines is its own step.
  { blankLine: 'always', prev: '*', next: MULTILINE },
  { blankLine: 'always', prev: MULTILINE, next: '*' },
  { blankLine: 'always', prev: '*', next: ['block-like', 'try', 'for', 'while', 'switch'] },
  { blankLine: 'always', prev: ['block-like', 'try', 'for', 'while', 'switch'], next: '*' },
];

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/*.d.ts', 'site/**'],
  },
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({ ...config, files: TS })),
  {
    files: TS,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { '@stylistic': stylistic },
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/return-await': ['error', 'in-try-catch'],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      eqeqeq: ['error', 'always'],
      '@stylistic/padding-line-between-statements': ['error', ...padding],
    },
  },
  { ...codeQuality.configs.strict, files: TS },
  { ...asyncSafety.configs.recommended, files: TS },
  { ...security.configs.recommended, files: TS },
  { ...observability.configs.recommended, files: TS },
  { ...contracts.configs.recommended, files: TS },
  {
    ...monorepo.configs.recommended,
    files: TS,
    rules: {
      ...monorepo.configs.recommended.rules,
      'noctcore-monorepo/no-unexported-subpath-import': ['error', { scopes: ['@noctcore'] }],
    },
  },
  {
    // Library code never writes to the console: the core reports through its
    // audit and telemetry ports and the Nest package through Nest's Logger, so
    // the app decides where it lands.
    files: ['packages/*/src/**/*.ts'],
    rules: { 'no-console': 'error' },
  },
  {
    // The `./browser` entry runs in a page: it imports nothing outside its own
    // folder (the rest of the package is Node code, and so is every bare
    // specifier a bundler would have to polyfill) and it uses no Node global.
    // `globalThis` and its other names are banned too: a Node global read off
    // them passes the bare-name check, and typechecks against @types/node.
    files: ['packages/uploads/src/browser/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!\\./(?!.*\\.\\.))',
              message: 'The browser entry imports only from its own folder.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        ...['Buffer', 'process', 'global', 'require', 'module', 'exports'],
        ...['__dirname', '__filename', 'setImmediate', 'clearImmediate'],
        ...['globalThis', 'self', 'window'],
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression',
          message: 'The browser entry imports only from its own folder, statically.',
        },
      ],
    },
  },
  {
    // Scripts and configs are the processes that own the environment, so they
    // read it directly.
    files: SCRIPTS,
    rules: { 'noctcore-contracts/no-direct-process-env': 'off' },
  },
  {
    // The example app's entry point owns its process: it reads the
    // environment once and hands it to readConfig, which checks it.
    files: ['examples/*/src/main.ts'],
    rules: { 'noctcore-contracts/no-direct-process-env': 'off' },
  },
  {
    // The integration suites read the service URLs from the environment the
    // same way; a test helper has no config module to go through.
    files: ['packages/*/tests/support/**/*.ts'],
    rules: { 'noctcore-contracts/no-direct-process-env': 'off' },
  },
  {
    // Command-line scripts print for a person reading a terminal, not for a
    // log pipeline, so a sentence with the value in it is the right output.
    files: ['scripts/**/*.ts', 'packages/*/scripts/**/*.ts'],
    rules: { 'noctcore-observability/structured-log-arguments': 'off' },
  },
  {
    files: TESTS,
    rules: {
      // Tests build hosts and fakes inline and hand them across as doubles.
      '@typescript-eslint/unbound-method': 'off',
      // Fakes implement Promise-returning contracts without doing any I/O.
      '@typescript-eslint/require-await': 'off',
      // Casts pin the exact shapes a case exercises.
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
    },
  },
  {
    // Integration suites and the store probe talk to real services (RustFS,
    // s3rver, clamd, Redis, an owner's R2 bucket) by design.
    files: ['**/*.int.test.ts', 'packages/*/tests/support/**/*.ts', 'packages/*/scripts/**/*.ts'],
    rules: {
      'noctcore-code-quality/no-real-network-in-unit-tests': 'off',
    },
  },
);
