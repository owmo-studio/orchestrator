import {resolve} from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {defineConfig} from 'electron-vite';
import orchestrator from '../package.json' with {type: 'json'};

const versionFile = resolve('../src/common/version.ts');

export default defineConfig({
    main: {
        plugins: [
            {
                // Orchestrator reads its version from its package.json, which isn't there once this is one file.
                name: 'orchestrator-version',
                enforce: 'pre',
                load: id => (id === versionFile ? `export const VERSION = ${JSON.stringify(orchestrator.version)};` : undefined),
            },
        ],
        build: {
            // Puts Temporal's client in the app, so an installed app needs no node_modules.
            externalizeDeps: false,
            rollupOptions: {input: {index: resolve('src/main/index.ts')}, output: {format: 'cjs', entryFileNames: '[name].cjs'}},
        },
    },
    preload: {
        build: {rollupOptions: {input: {index: resolve('src/preload/index.ts')}, output: {format: 'cjs', entryFileNames: '[name].cjs'}}},
    },
    renderer: {
        root: 'src/window',
        plugins: [react(), tailwindcss()],
        build: {rollupOptions: {input: resolve('src/window/index.html')}},
    },
});
