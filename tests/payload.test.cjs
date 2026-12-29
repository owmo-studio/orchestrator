const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const JSZip = require('jszip');
const {getPayloadPath} = require('../src/common/payloads');
const {packPayload, PackingError} = require('../src/jobs/payload');
const {makeRepo, writeArtwork} = require('./helpers/artwork.cjs');
const {defineJob} = require('./helpers/jobs.cjs');
const {isRunning, until} = require('./helpers/until.cjs');

function lab(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-payload-test-')));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    // Everything that packing makes on this machine goes in here, so a test can see what is left.
    const temporary = path.join(root, 'temporary');
    fs.mkdirSync(temporary);
    t.mock.method(os, 'tmpdir', () => temporary);
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const outputPath = path.join(project, 'job');
    const payloads = path.join(project, '.payloads');
    const pack = (artwork, options) =>
        packPayload(defineJob({outputPath, renderer: {type: 'browser', devicePixelRatio: 1, page: '/', ...artwork}}), 'an-id', options);
    const read = async () => {
        const {files} = await JSZip.loadAsync(fs.readFileSync(path.join(payloads, 'an-id.zip')));
        return Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name, file]) => [name, await file.async('string')])));
    };
    const listLeftovers = () => [...fs.readdirSync(temporary), ...(fs.existsSync(payloads) ? fs.readdirSync(payloads) : [])];
    return {root, project, outputPath, payloads, pack, read, listLeftovers};
}

test('a payload is next to the folder of its job', () => {
    assert.equal(getPayloadPath('/Volumes/Renders/blue/2026-12-31_study', 'an-id'), '/Volumes/Renders/blue/.payloads/an-id.zip');
});

test('a job with a URL packs nothing', async t => {
    const f = lab(t);
    const job = defineJob({outputPath: f.outputPath});
    assert.equal(await packPayload(job, 'an-id'), job);
    assert.deepEqual(f.listLeftovers(), []);
});

test('a folder is packed as it is, without hidden files, and with what its links lead to', async t => {
    const f = lab(t);
    const folder = writeArtwork(path.join(f.root, 'site'));
    for (const name of ['.env', '.git/config']) {
        fs.mkdirSync(path.dirname(path.join(folder, name)), {recursive: true});
        fs.writeFileSync(path.join(folder, name), 'secret');
    }
    fs.mkdirSync(path.join(f.root, 'library'));
    fs.writeFileSync(path.join(f.root, 'library/lib.js'), 'library');
    fs.symlinkSync(path.join(f.root, 'library'), path.join(folder, 'linked'));
    fs.symlinkSync(folder, path.join(folder, 'js/loop'));
    fs.symlinkSync(path.join(f.root, 'nowhere'), path.join(folder, 'broken'));
    const steps = [];
    const packed = await f.pack({folder}, {onProgress: step => steps.push(step)});
    assert.equal(packed.renderer.folder, folder);
    const files = await f.read();
    assert.deepEqual(Object.keys(files).sort(), ['index.html', 'js/draw.js', 'linked/lib.js']);
    assert.equal(files['linked/lib.js'], 'library');
    assert.equal(steps[0], 'Packing 3 files');
    assert.match(steps[1], /^Copying \d+ KB to .+\/\.payloads$/);
    assert.deepEqual(f.listLeftovers(), ['an-id.zip']);
});

test('a tag, a branch and a full hash each give their exact commit', async t => {
    const f = lab(t);
    const repo = makeRepo(path.join(f.root, 'repo'));
    const first = repo.commit({'index.html': 'one', 'photos/a.hdr': 'photo', '.gitattributes': '/photos export-ignore\n'});
    repo.git('tag', 'v1');
    repo.git('tag', '--annotate', 'v1-noted', '--message', 'a note');
    const second = repo.commit({'index.html': 'two'});
    repo.git('checkout', '--quiet', '-b', 'feature/new-look');
    const third = repo.commit({'index.html': 'three'});
    for (const [ref, hash, text] of [
        ['v1', first, 'one'],
        ['v1-noted', first, 'one'],
        ['main', second, 'two'],
        ['feature/new-look', third, 'three'],
        [first, first, 'one'],
    ]) {
        const packed = await f.pack({commit: {repo: repo.path, ref}});
        assert.deepEqual(packed.renderer.commit, {repo: repo.path, ref: hash});
        const files = await f.read();
        assert.equal(files['index.html'], text, ref);
        assert.equal(files['photos/a.hdr'], 'photo', 'files that Git leaves out of archives are there');
    }
    // The job file has the hash, so the same commit is packed after the branch has moved.
    const {renderer} = await f.pack({commit: {repo: repo.path, ref: 'main'}});
    repo.git('checkout', '--quiet', 'main');
    repo.commit({'index.html': 'later'});
    await f.pack(renderer);
    assert.equal((await f.read())['index.html'], 'two');
});

test('a build runs in the commit, without the settings for the Orchestrator itself', async t => {
    const f = lab(t);
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.npm_config_loglevel = 'silent';
    t.after(() => {
        delete process.env.npm_config_loglevel;
        if (before === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = before;
    });
    const repo = makeRepo(path.join(f.root, 'repo'));
    repo.commit({'source.txt': 'source'});
    const build = 'mkdir dist\nfalse || echo "$(cat source.txt) [$NODE_ENV$npm_config_loglevel]" > dist/index.html';
    await f.pack({commit: {repo: repo.path, ref: 'main', build, folder: 'dist'}});
    assert.deepEqual(await f.read(), {'index.html': 'source []\n'});
    assert.ok(!fs.existsSync(path.join(repo.path, 'dist')), 'the repo itself is left alone');
});

test('whatever goes wrong is explained, and leaves nothing behind', async t => {
    const f = lab(t);
    const repo = makeRepo(path.join(f.root, 'repo'));
    const hash = repo.commit({'index.html': 'one'});
    const commit = overrides => ({commit: {repo: repo.path, ref: 'main', ...overrides}});
    for (const [artwork, reason] of [
        [commit({ref: 'v9'}), /^Could not get v9 from .+\/repo\. It ended with code 128:\n.*v9/s],
        [commit({ref: hash.slice(0, 7)}), /A commit needs its full hash, with 40 characters/],
        [commit({repo: path.join(f.root, 'nothing')}), /^Could not get main from .+nothing/],
        [
            commit({build: 'echo compiling\necho "no such module" >&2\nexit 3\n'}),
            /^The build of main failed\. It ended with code 3:\ncompiling\nno such module$/,
        ],
        [commit({build: '(sleep 0.2; echo "said late") &\nexit 1'}), /:\nsaid late$/],
        [commit({build: 'false\ntrue'}), /^The build of main failed/],
        [commit({folder: 'dist'}), /^main has no folder "dist"\. If a build makes it, add the command as "build"$/],
        [{...commit(), page: '/other.html?a=1'}, /^The page \/other\.html\?a=1 isn't in the files to host, because there is no other\.html$/],
    ]) {
        await assert.rejects(f.pack(artwork), err => err instanceof PackingError && reason.test(err.message), String(reason));
        assert.deepEqual(f.listLeftovers(), []);
    }
});

test('a copy that fails is explained, and leaves nothing behind', async t => {
    const f = lab(t);
    const folder = writeArtwork(path.join(f.root, 'site'));
    t.mock.method(fs.promises, 'copyFile', async (_, target) => {
        fs.writeFileSync(target, 'half');
        throw new Error('ENOSPC: no space left on device');
    });
    await assert.rejects(f.pack({folder}), {name: 'PackingError', message: /^Could not copy the files to .+\.payloads\. ENOSPC: no space left on device$/});
    assert.deepEqual(f.listLeftovers(), []);
});

test('stopping a build stops everything it started, and leaves nothing behind', async t => {
    const f = lab(t);
    const repo = makeRepo(path.join(f.root, 'repo'));
    repo.commit({'index.html': 'one'});
    const started = path.join(f.root, 'started');
    const stop = new AbortController();
    const packing = f.pack({commit: {repo: repo.path, ref: 'main', build: `sleep 300 & echo $! > "${started}"\nwait`}}, {signal: stop.signal});
    const rejected = assert.rejects(packing, {name: 'AbortError'});
    const pid = Number(await until(() => fs.existsSync(started) && fs.readFileSync(started, 'utf8')));
    stop.abort();
    await rejected;
    assert.ok(!isRunning(pid));
    assert.deepEqual(f.listLeftovers(), []);
});
