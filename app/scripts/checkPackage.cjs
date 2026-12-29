// Opens the packaged app like on a new Mac: it asks for the server's address, and remembers it. Closing its window quits it.
const assert = require('node:assert/strict');
const {once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {_electron} = require('playwright-core');
const {version} = require('../../package.json');
const {hasUuid} = require('./uuid.cjs');

const RELEASE = path.join(__dirname, '../release');
const EXECUTABLE = process.platform === 'darwin' ? 'Render Manager.app/Contents/MacOS/Render Manager' : 'render-manager';
// Nothing answers here.
const ADDRESS = 'localhost:9';

function findExecutable() {
    const folder = fs.readdirSync(RELEASE).find(name => fs.existsSync(path.join(RELEASE, name, EXECUTABLE)));
    assert.ok(folder, 'Run "npm run package" first');
    return path.join(RELEASE, folder, EXECUTABLE);
}

async function open(userData) {
    // An installed app must not follow the terminal's settings.
    const {TEMPORAL_ADDRESS: _, ...env} = process.env;
    const app = await _electron.launch({
        executablePath: findExecutable(),
        args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), `--user-data-dir=${userData}`],
        env: {...env, NODE_ENV: 'test'},
    });
    return {app, page: await app.firstWindow()};
}

async function main() {
    // Without its own ID, macOS keeps the app from the server.
    if (process.platform === 'darwin') assert.ok(hasUuid(findExecutable(), 'studio.owmo.render-manager'));
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'render-manager-package-'));
    try {
        const first = await open(userData);
        const dialog = first.page.getByRole('dialog', {name: 'Choose the server'});
        await dialog.getByRole('textbox').fill('not an address');
        await dialog.getByRole('button', {name: 'Connect'}).click();
        await dialog.getByRole('alert').waitFor();
        await dialog.getByRole('textbox').fill(ADDRESS);
        await dialog.getByRole('button', {name: 'Connect'}).click();
        await dialog.waitFor({state: 'detached'});
        assert.equal(await first.app.evaluate(({app}) => app.getVersion()), version);
        await first.app.close();

        const second = await open(userData);
        await second.page.getByText(ADDRESS).waitFor();
        assert.equal(await second.page.getByRole('dialog').count(), 0);
        const exited = once(second.app.process(), 'exit', {signal: AbortSignal.timeout(10_000)});
        await second.app.evaluate(({BrowserWindow}) => setTimeout(() => BrowserWindow.getAllWindows()[0].close()));
        await exited;
    } finally {
        fs.rmSync(userData, {recursive: true, force: true});
    }
    console.log('The packaged app works');
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
