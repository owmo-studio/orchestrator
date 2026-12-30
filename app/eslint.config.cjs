const js = require('@eslint/js');
const ts = require('@typescript-eslint/eslint-plugin');
const prettier = require('eslint-config-prettier/flat');
const {defineConfig, globalIgnores} = require('eslint/config');

// ESLint, TypeScript and Prettier come from Orchestrator's own node_modules, one folder up.
const ORCHESTRATOR = {
    regex: '^(\\.\\./)+src/(?!client$)',
    message: 'Use src/client.ts. Add what is missing there, so there is one place that shows what the app needs.',
};

module.exports = defineConfig([
    globalIgnores(['out/**', 'release/**']),
    {
        files: ['src/**/*.{ts,tsx}'],
        extends: [js.configs.recommended, ts.configs['flat/recommended'], prettier],
        languageOptions: {parserOptions: {project: './tsconfig.json', tsconfigRootDir: __dirname}},
        rules: {
            '@typescript-eslint/no-floating-promises': 'error',
            '@typescript-eslint/no-deprecated': 'warn',
            '@typescript-eslint/no-restricted-imports': ['error', {patterns: [ORCHESTRATOR]}],
            'object-shorthand': ['error', 'always'],
        },
    },
    {
        // The window runs in a browser, so it can use Orchestrator's types but none of its code.
        files: ['src/window/**/*.{ts,tsx}', 'src/shared/**/*.ts', 'src/preload/**/*.ts'],
        rules: {
            '@typescript-eslint/no-restricted-imports': [
                'error',
                {patterns: [ORCHESTRATOR, {regex: '^(\\.\\./)+src/client$', allowTypeImports: true, message: 'Only the types. The code runs in src/main.'}]},
            ],
        },
    },
]);
