const {builtinModules} = require('node:module');
const js = require('@eslint/js');
const ts = require('@typescript-eslint/eslint-plugin');
const prettier = require('eslint-config-prettier/flat');
const {defineConfig, globalIgnores} = require('eslint/config');

module.exports = defineConfig([
    globalIgnores(['lib/**']),
    {
        files: ['src/**/*.ts'],
        extends: [js.configs.recommended, ts.configs['flat/recommended'], prettier],
        languageOptions: {
            parserOptions: {project: './tsconfig.json', tsconfigRootDir: __dirname},
        },
        rules: {
            '@typescript-eslint/no-floating-promises': 'error',
            '@typescript-eslint/no-deprecated': 'warn',
            '@typescript-eslint/no-unused-vars': ['warn', {argsIgnorePattern: '^_', varsIgnorePattern: '^_'}],
            '@typescript-eslint/no-explicit-any': 'off',
            'object-shorthand': ['error', 'always'],
        },
    },
    {
        files: ['src/workflows.ts', 'src/workflows-*.ts', 'src/workflows/*.ts'],
        rules: {
            'no-restricted-imports': ['error', ...builtinModules.filter(name => name !== 'assert').flatMap(name => [name, `node:${name}`])],
        },
    },
]);
