const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {publishFile} = require('../src/capture/publish');
const {WorkerRun} = require('../src/workers/workerRun');
const {setImmediate: flush} = require('node:timers/promises');
const {until} = require('./helpers/until.cjs');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-publish-test-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const [source, folder] = [path.join(root, 'capture.png'), path.join(root, 'output')];
    fs.writeFileSync(source, 'a finished frame');
    fs.mkdirSync(folder);
    const stop = new AbortController();
    const waits = [];
    const options = {signal: stop.signal, onWaiting: missing => waits.push(missing), confirm: async () => {}};
    const publish = overrides => publishFile(source, path.join(folder, 'a.png'), {...options, ...overrides});
    const assertNothingTracked = () => {
        const records = path.join(WorkerRun.current.path, 'partial');
        assert.deepEqual(fs.existsSync(records) ? fs.readdirSync(records) : [], []);
    };
    return {assertNothingTracked, folder, publish, source, stop, waits};
}

test('a file is copied under a temporary name, then takes its place', async t => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.folder, 'a.png'), 'an earlier frame');
    const copyFile = fs.promises.copyFile;
    t.mock.method(fs.promises, 'copyFile', async (source, destination) => {
        assert.match(path.basename(destination), /^\.capture-/);
        await copyFile(source, destination);
        assert.equal(fs.readFileSync(path.join(f.folder, 'a.png'), 'utf8'), 'an earlier frame');
    });
    await f.publish();
    assert.deepEqual(fs.readdirSync(f.folder), ['a.png']);
    assert.equal(fs.readFileSync(path.join(f.folder, 'a.png'), 'utf8'), 'a finished frame');
    assert.deepEqual(f.waits, []);
    f.assertNothingTracked();
});

test('a folder that goes away during the copy is waited for, and the copy starts again', async t => {
    const f = fixture(t);
    const copyFile = fs.promises.copyFile;
    let copies = 0;
    t.mock.method(fs.promises, 'copyFile', async (source, destination) => {
        if (++copies === 1) {
            fs.writeFileSync(destination, 'a fini');
            fs.renameSync(f.folder, `${f.folder}-away`);
            throw new Error('Device not configured');
        }
        await copyFile(source, destination);
    });
    const published = f.publish();
    await until(() => f.waits.length === 1);
    assert.equal(fs.existsSync(f.folder), false, 'the missing folder is not created');
    fs.renameSync(`${f.folder}-away`, f.folder);
    await published;
    assert.deepEqual(f.waits, [f.folder, null]);
    assert.deepEqual(fs.readdirSync(f.folder), ['a.png']);
    assert.equal(fs.readFileSync(path.join(f.folder, 'a.png'), 'utf8'), 'a finished frame');
    f.assertNothingTracked();
});

test('a copy that keeps failing on a connected drive gives up, and leaves nothing behind', async t => {
    const f = fixture(t);
    const copy = t.mock.method(fs.promises, 'copyFile', async (_, destination) => {
        fs.writeFileSync(destination, 'a fini');
        throw new Error('No space left on device');
    });
    await assert.rejects(f.publish(), /No space left/);
    assert.equal(copy.mock.callCount(), 3);
    assert.deepEqual(fs.readdirSync(f.folder), []);
    f.assertNothingTracked();
});

test('a copy that came out short is not published', async t => {
    const f = fixture(t);
    t.mock.method(fs.promises, 'copyFile', async (_, destination) => fs.writeFileSync(destination, 'a fini'));
    await assert.rejects(f.publish(), /Copied 6 of 16 bytes/);
    assert.deepEqual(fs.readdirSync(f.folder), []);
});

test('a cancel ends the wait, and a copy that never answers', async t => {
    const f = fixture(t);
    fs.renameSync(f.folder, `${f.folder}-away`);
    const waiting = assert.rejects(f.publish(), /cancelled/);
    await until(() => f.waits.length === 1);
    f.stop.abort(new Error('cancelled'));
    await waiting;

    const g = fixture(t);
    let answer;
    t.mock.method(fs.promises, 'copyFile', (_, destination) => new Promise(resolve => (answer = () => resolve(fs.writeFileSync(destination, 'late')))));
    const stuck = assert.rejects(g.publish(), /cancelled/);
    await until(() => answer);
    g.stop.abort(new Error('cancelled'));
    await stuck;
    // The drive answers after all.
    answer();
    await until(() => fs.readdirSync(path.join(WorkerRun.current.path, 'partial')).length === 0);
    assert.deepEqual(fs.readdirSync(g.folder), []);
});

test('a file that is not wanted any more is not published', async t => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.folder, 'a.png'), 'a newer frame');
    const confirm = async () => {
        assert.equal(fs.readdirSync(f.folder).length, 2, 'the copy is complete by now');
        throw new Error('the job ended');
    };
    await assert.rejects(f.publish({confirm}), /the job ended/);
    assert.deepEqual(fs.readdirSync(f.folder), ['a.png']);
    assert.equal(fs.readFileSync(path.join(f.folder, 'a.png'), 'utf8'), 'a newer frame');
    f.assertNothingTracked();
});

test('a copy that is stuck after its drive returned starts again, and a slow one is left to finish', async t => {
    t.mock.timers.enable({apis: ['Date', 'setTimeout']});
    const f = fixture(t);
    const copyFile = fs.promises.copyFile;
    const partials = [];
    let answer;
    t.mock.method(fs.promises, 'copyFile', async (source, destination) => {
        partials.push(destination);
        if (partials.length > 1) return copyFile(source, destination);
        fs.writeFileSync(destination, 'a');
        await new Promise(resolve => (answer = resolve));
        fs.writeFileSync(destination, 'late');
    });
    // The clock is mocked but the disk isn't, so time only moves on once the disk has answered.
    let openCalls = 0;
    for (const name of ['stat', 'rename']) {
        const call = fs.promises[name];
        t.mock.method(fs.promises, name, (...args) => {
            openCalls++;
            return call(...args).finally(() => openCalls--);
        });
    }
    const pass = async minutes => {
        for (let step = 0; step < minutes * 6; step++) {
            t.mock.timers.tick(10_000);
            do await flush();
            while (openCalls > 0);
        }
    };
    let isPublished = false;
    const published = f.publish().then(() => (isPublished = true));
    while (!answer) await flush();
    await pass(30);
    assert.equal(partials.length, 1, 'a long copy on a connected drive is no reason to start again');

    fs.renameSync(f.folder, `${f.folder}-away`);
    await pass(10);
    assert.deepEqual(f.waits, [f.folder]);
    fs.renameSync(`${f.folder}-away`, f.folder);
    await pass(4);
    assert.deepEqual(f.waits, [f.folder, null]);
    fs.appendFileSync(partials[0], ' bit more');
    await pass(4);
    assert.equal(partials.length, 1, 'the copy moved on');
    while (!isPublished) await pass(1);
    await published;
    assert.equal(partials.length, 2);
    assert.notEqual(partials[0], partials[1]);
    assert.equal(fs.readFileSync(path.join(f.folder, 'a.png'), 'utf8'), 'a finished frame');

    // The stuck copy can still go on, and then cleans up after itself.
    answer();
    const deadline = performance.now() + 5000;
    while (fs.readdirSync(f.folder).length > 1 && performance.now() < deadline) await flush();
    assert.deepEqual(fs.readdirSync(f.folder), ['a.png']);
});
