const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setImmediate: flush} = require('node:timers/promises');
const {test} = require('node:test');
const {callDrive, DriveNotAnswering, getDrive, hasOpenDriveCalls, isFolderAvailable, isMounted} = require('../src/common/drives');
const {DriveWatch} = require('../src/workers/driveWatch');
const {DriveSlots} = require('../src/workers/slots');

const ROOT = '/Volumes/Renders/art';

function fixture(t, mounted = true) {
    t.mock.timers.enable({apis: ['Date', 'setTimeout']});
    for (const level of ['log', 'warn']) t.mock.method(console, level, () => {});
    const drives = {Renders: mounted, Other: true};
    const watch = new DriveWatch(async drive => drives[path.basename(drive)]);
    const tick = async ms => {
        for (let passed = 0; passed < ms; passed += 2000) {
            t.mock.timers.tick(2000);
            await flush();
        }
    };
    return {drives, tick, watch};
}
const isDriveMissing = err => err.type === 'DriveMissing';
const signal = new AbortController().signal;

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
        DriveNotAnswering,
    );
    t.mock.timers.tick(30_000);
    await call;
    assert.equal(hasOpenDriveCalls(), true);
    end();
    await flush();
    assert.equal(hasOpenDriveCalls(), false);
    assert.equal(await callDrive(async () => 'answer'), 'answer');
});

test('a worker waits while its drive is missing, and carries on when it returns', async t => {
    const {drives, tick, watch} = fixture(t);
    await watch.start(ROOT);
    assert.equal(watch.missing, undefined);
    drives.Renders = false;
    await tick(2000);
    assert.equal(watch.missing, '/Volumes/Renders');
    let ready = false;
    const waiting = watch.untilReady(signal).then(() => (ready = true));
    await tick(60 * 60 * 1000);
    assert.equal(ready, false);
    drives.Renders = true;
    await tick(2000);
    await waiting;
    assert.equal(watch.missing, undefined);
    watch.stop();
});

test('a new worker waits a moment before it takes work', async t => {
    const {tick, watch} = fixture(t);
    await watch.start(ROOT);
    const slots = new DriveSlots(1, watch, 3000);
    let given = 0;
    const first = slots.reserveSlot({}, signal).then(() => given++);
    await flush();
    assert.deepEqual([given, slots.tryReserveSlot()], [0, null]);
    await tick(4000);
    await first;
    slots.releaseSlot();
    assert.ok(slots.tryReserveSlot());
    watch.stop();
});

test("a task for another job's missing drive is handed back, and the worker carries on", async t => {
    const {drives, watch} = fixture(t);
    await watch.start(ROOT);
    await watch.require('/Volumes/Other/job');
    await watch.require('/Users/me/out');
    drives.Other = false;
    await assert.rejects(watch.require('/Volumes/Other/job'), isDriveMissing);
    assert.equal(watch.missing, undefined);
    drives.Renders = false;
    await assert.rejects(watch.require(ROOT), isDriveMissing);
    assert.equal(watch.missing, '/Volumes/Renders', 'the next task is not taken before the regular check');
    watch.stop();
});

test('work that fails because its drive went away is handed back, and other failures are not', async t => {
    const {drives, watch} = fixture(t);
    const fail = isGone => async () => {
        drives.Renders = !isGone;
        throw new Error('write failed');
    };
    await assert.rejects(watch.guard(ROOT, signal, fail(false)), /write failed/);
    await assert.rejects(watch.guard(ROOT, signal, fail(true)), isDriveMissing);
    drives.Renders = true;
    await assert.rejects(watch.guard(ROOT, AbortSignal.abort(), fail(true)), /write failed/);
    drives.Renders = true;
    // The drive still counts as connected, but a call on it took too long.
    const noAnswer = async () => {
        throw new DriveNotAnswering('no answer');
    };
    await assert.rejects(watch.guard(ROOT, signal, noAnswer), isDriveMissing);
    watch.stop();
});

test('slots are limited, and none are given out while a drive is missing', async t => {
    const {drives, tick, watch} = fixture(t);
    await watch.start(ROOT);
    const slots = new DriveSlots(2, watch);
    await slots.reserveSlot({}, signal);
    assert.ok(slots.tryReserveSlot());
    assert.equal(slots.tryReserveSlot(), null);
    let given = 0;
    const third = slots.reserveSlot({}, signal).then(() => given++);
    drives.Renders = false;
    await tick(2000);
    slots.releaseSlot();
    await tick(10_000);
    assert.equal(given, 0);
    assert.equal(slots.tryReserveSlot(), null);
    drives.Renders = true;
    await tick(2000);
    await third;
    assert.equal(given, 1);

    const stop = new AbortController();
    const fourth = slots.reserveSlot({}, stop.signal);
    stop.abort();
    await assert.rejects(fourth, {name: 'AbortError'});
    slots.releaseSlot();
    assert.ok(slots.tryReserveSlot(), 'a wait that was given up holds no slot');
    watch.stop();
});
