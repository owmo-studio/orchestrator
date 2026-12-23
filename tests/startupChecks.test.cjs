const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {after, test} = require('node:test');
const {findFreeFolder, getOutputRoot, listProjects, makeLabel} = require('../src/common/outputRoot');
const {checkChrome, checkScriptTools} = require('../src/workers/startupChecks');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-startup-test-'));
after(() => fs.rmSync(root, {recursive: true, force: true}));

test('the output folder comes from the settings in production, and is in this repo for tests', () => {
    assert.equal(getOutputRoot({NODE_ENV: 'production'}), undefined);
    assert.equal(getOutputRoot({NODE_ENV: 'production', OUTPUT_ROOT_PATH: '/Volumes/Renders'}), '/Volumes/Renders');
    assert.equal(getOutputRoot({OUTPUT_ROOT_PATH: '/Volumes/Renders'}), path.join(__dirname, '../out'));
});

test('projects are the folders in the output folder, by name', () => {
    const outputs = path.join(root, 'outputs');
    for (const name of ['symbiosis', 'Entropy', '.hidden', 'entropy-2/2026-01-01_a']) fs.mkdirSync(path.join(outputs, name), {recursive: true});
    fs.writeFileSync(path.join(outputs, 'notes.txt'), '');
    assert.deepEqual(listProjects(outputs), ['Entropy', 'entropy-2', 'symbiosis']);
    assert.throws(() => listProjects(path.join(root, 'none')), {code: 'ENOENT'});
});

test('a label is lowercase, with dashes between its words', () => {
    const labels = {'n1000 Entropy_b03': 'n1000-entropy-b03', ' LKG  Portrait - 5min ': 'lkg-portrait-5min', 'study-1': 'study-1', '_ -': ''};
    for (const [text, label] of Object.entries(labels)) assert.equal(makeLabel(text), label);
});

test('a new job gets a folder of its own, with a version if the name is taken', () => {
    const taken = new Set();
    const names = [1, 2, 3].map(() => {
        const folder = findFreeFolder('/renders/entropy', 'study-1', candidate => taken.has(candidate));
        taken.add(folder);
        return folder.replace(/\d{4}-\d{2}-\d{2}/, 'DATE');
    });
    assert.deepEqual(names, ['/renders/entropy/DATE_study-1', '/renders/entropy/DATE_study-1_v2', '/renders/entropy/DATE_study-1_v3']);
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
