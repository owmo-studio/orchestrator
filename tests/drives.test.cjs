const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setImmediate: flush} = require('node:timers/promises');
const {test} = require('node:test');
const {callDrive, DriveUnavailable, getDrive, hasOpenDriveCalls, isFolderAvailable, isMounted, requireDrive} = require('../src/common/drives');

test('only paths under /Volumes are on a drive', () => {
    assert.equal(getDrive('/Volumes/Renders/art/job'), '/Volumes/Renders');
    assert.equal(getDrive('/Volumes/Renders'), '/Volumes/Renders');
    for (const local of ['/Users/me/out', '/Volumes', '/tmp/Volumes/Renders']) assert.equal(getDrive(local), undefined);
});

test('a folder left where a drive should be does not count as the drive', async t => {
    const mounts = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-drives-test-'));
    t.after(() => fs.rmSync(mounts, {recursive: true, force: true}));
    fs.mkdirSync(path.join(mounts, 'leftover'));
    assert.equal(await isMounted(path.join(mounts, 'leftover')), false);
    assert.equal(await isMounted(path.join(mounts, 'missing')), false);
    assert.equal(await isFolderAvailable(path.join(mounts, 'leftover')), true);
    assert.equal(await isFolderAvailable(path.join(mounts, 'missing')), false);
    // How macOS lists its own disk.
    fs.symlinkSync('/', path.join(mounts, 'Macintosh HD'));
    assert.equal(await isMounted(path.join(mounts, 'Macintosh HD')), true);
});

test('a drive that never answers counts as missing, and is asked only once at a time', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let answer;
    const lstat = t.mock.method(fs.promises, 'lstat', () => new Promise(resolve => (answer = resolve)));
    for (let i = 0; i < 3; i++) {
        const asked = isMounted('/Volumes/Slow');
        await flush();
        t.mock.timers.tick(10_000);
        assert.equal(await asked, false);
    }
    assert.equal(lstat.mock.callCount(), 1);
    answer({isSymbolicLink: () => true});
    await flush();
    const asked = isMounted('/Volumes/Slow');
    answer({isSymbolicLink: () => true});
    assert.equal(await asked, true);
});

test('a drive is asked again when a call on it never returns, but less and less often', async t => {
    t.mock.timers.enable({apis: ['Date', 'setTimeout']});
    const answers = [];
    t.mock.method(fs.promises, 'lstat', () => new Promise(resolve => answers.push(resolve)));
    const askFor = async minutes => {
        for (let passed = 0; passed < minutes * 60; passed += 2) {
            void isMounted('/Volumes/Stuck');
            t.mock.timers.tick(2000);
            await flush();
        }
    };
    await askFor(2);
    assert.equal(answers.length, 2);
    await askFor(24 * 60);
    assert.ok(answers.length <= 12, `${answers.length} calls hold a thread after a day`);
    // One answer is enough, even though the older calls never return.
    answers.at(-1)({isSymbolicLink: () => true});
    await flush();
    const asked = isMounted('/Volumes/Stuck');
    answers.at(-1)({isSymbolicLink: () => true});
    assert.equal(await asked, true);
    for (const answer of answers) answer({isSymbolicLink: () => true});
    await flush();
});

test('a file call has a time limit, and counts as open until it really ends', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let end;
    const call = assert.rejects(
        callDrive(() => new Promise(resolve => (end = resolve))),
        DriveUnavailable,
    );
    t.mock.timers.tick(30_000);
    await call;
    assert.equal(hasOpenDriveCalls(), true);
    end();
    await flush();
    assert.equal(hasOpenDriveCalls(), false);
    assert.equal(await callDrive(async () => 'answer'), 'answer');
});

test('work that needs a missing drive fails at once and says what to do, and other work carries on', async () => {
    const drive = '/Volumes/owmo-no-such-drive';
    const message = `${drive} is not connected to this machine. Connect it, then retry`;
    for (const target of [drive, `${drive}/job/a`]) await assert.rejects(requireDrive(target), new DriveUnavailable(message));
    await requireDrive('/Users/me/out');
});
