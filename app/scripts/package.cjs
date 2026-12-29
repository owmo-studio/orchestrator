// Makes the installer. The app isn't signed by Apple, so it's for your own Macs: build it on the Mac that uses it.
const path = require('node:path');
const {build} = require('electron-builder');
const {version} = require('../../package.json');

const isUnpacked = process.argv.includes('--dir');

build({
    projectDir: path.join(__dirname, '..'),
    dir: isUnpacked,
    config: {
        appId: 'studio.owmo.render-manager',
        productName: 'Render Manager',
        // The app has the same version as the rest of Orchestrator.
        extraMetadata: {version},
        directories: {output: 'release'},
        // The build in out/ has everything in it.
        files: ['out/**', 'package.json', '!node_modules'],
        // Made from build/icon.svg.
        icon: 'build/icon.png',
        npmRebuild: false,
        publish: null,
        mac: {category: 'public.app-category.graphics-design', target: 'dmg', identity: '-', hardenedRuntime: false, notarize: false},
        linux: {target: 'dir', category: 'Graphics', executableName: 'render-manager'},
    },
}).then(
    files => console.log(isUnpacked ? 'Built app/release' : files.join('\n')),
    err => {
        console.error(err);
        process.exitCode = 1;
    },
);
