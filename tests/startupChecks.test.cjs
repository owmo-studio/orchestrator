const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {after, test} = require('node:test');
const {getOutputRoot} = require('../src/common/outputRoot');
const {checkChrome, checkOutputRoot, checkScriptTools} = require('../src/workers/startupChecks');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-startup-test-'));
after(() => fs.rmSync(root, {recursive: true, force: true}));

test('production needs an output folder in its settings, and tests use the one in this repo', async () => {
    assert.equal(getOutputRoot({NODE_ENV: 'production'}), undefined);
    assert.equal(getOutputRoot({NODE_ENV: 'production', OUTPUT_ROOT_PATH: '/Volumes/Renders'}), '/Volumes/Renders');
    assert.equal(getOutputRoot({OUTPUT_ROOT_PATH: '/Volumes/Renders'}), path.join(__dirname, '../out'));
    assert.match((await checkOutputRoot(undefined))[0], /Set OUTPUT_ROOT_PATH/);
});

test('the output folder must be there and writable, and is never created', async t => {
    assert.deepEqual(await checkOutputRoot(root), []);
    assert.deepEqual(await checkOutputRoot('/Volumes/owmo-no-such-drive/art'), ['The output drive /Volumes/owmo-no-such-drive is not connected']);
    const missing = path.join(root, 'missing');
    assert.match((await checkOutputRoot(missing))[0], /missing does not exist/);
    assert.equal(fs.existsSync(missing), false);
    const locked = path.join(root, 'locked');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o500);
    t.after(() => fs.chmodSync(locked, 0o700));
    if (process.getuid() !== 0) assert.match((await checkOutputRoot(locked))[0], /not writable/);
});

test('Chrome must open and draw with the GPU', async () => {
    const check = renderer => checkChrome(async () => renderer);
    assert.deepEqual(await check('ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)'), []);
    assert.match(
        (await check('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0)), SwiftShader driver)'))[0],
        /renders in software, with ANGLE \(Google/,
    );
    assert.match((await check('Mesa llvmpipe (LLVM 15)'))[0], /renders in software/);
    assert.match((await check(undefined))[0], /WebGL isn't available/);
    const broken = checkChrome(async () => {
        throw new Error('no Chrome here');
    });
    assert.match((await broken)[0], /doesn't open: no Chrome here/);
});

test('every missing script tool is named', () => {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ffmpeg'), '', {mode: 0o755});
    fs.writeFileSync(path.join(bin, 'notes'), '', {mode: 0o644});
    fs.mkdirSync(path.join(bin, 'folder'));
    const names = tools => checkScriptTools(tools, `/nowhere:${bin}`).map(problem => problem.split(' ')[0]);
    assert.deepEqual(names('ffmpeg'), []);
    assert.deepEqual(names(''), []);
    assert.deepEqual(names('ffmpeg, notes ,folder,magick'), ['notes', 'folder', 'magick']);
});
