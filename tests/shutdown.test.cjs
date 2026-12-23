const assert = require('node:assert/strict');
const {execFileSync, spawn} = require('node:child_process');
const path = require('node:path');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {makeDrive} = require('./helpers/fakeDrive.cjs');
const {until} = require('./helpers/until.cjs');

// A stand-in worker with one task that ends after `ms`, unless it is told to stop.
const worker = `
const {MockActivityEnvironment} = require('@temporalio/testing');
const {runTask} = require('./src/workers/runningTasks');
const {handleStopSignals} = require('./src/workers/shutdown');
const {keepAwake} = require('./src/workers/keepAwake');
const ms = Number(process.argv[1]);
keepAwake();
handleStopSignals({stopTakingWork: () => console.log('no new work')});
new MockActivityEnvironment().run(() => runTask({jobName: 'test', run: 1, label: 'capture seed frame 7'}, signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
    setTimeout(resolve, ms);
}))).then(() => console.log('task finished'), err => console.log('task handed back: ' + err.type)).then(() => process.exit(0));
console.log('ready');
`;

async function startWorker(t, ms) {
    const child = spawn(process.execPath, ['--require', 'ts-node/register', '-e', worker, String(ms)], {
        cwd: path.join(__dirname, '..'),
        stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => child.kill('SIGKILL'));
    const state = {output: '', child, exited: new Promise(resolve => child.once('exit', resolve))};
    child.stdout.on('data', data => (state.output += data));
    await until(() => state.output.includes('ready'));
    return state;
}

test('one Ctrl+C, which npm passes on twice, lets the current work finish', async t => {
    const {child, exited, ...state} = await startWorker(t, 2500);
    child.stdout.on('data', data => (state.output += data));
    child.kill('SIGINT');
    await delay(100);
    child.kill('SIGINT');
    await exited;
    assert.match(state.output, /no new work\nFinishing before stopping: capture seed frame 7\.\nPress Ctrl\+C again/);
    assert.match(state.output, /task finished/);
    assert.equal(state.output.match(/no new work/g).length, 1);
});

test('a second Ctrl+C hands the work back', async t => {
    const state = await startWorker(t, 60000);
    state.child.kill('SIGINT');
    await delay(700);
    state.child.kill('SIGINT');
    await state.exited;
    assert.match(state.output, /task handed back: WorkerStopped/);
});

for (const signal of ['SIGTERM', 'SIGHUP']) {
    test(`${signal} hands the work back straight away`, async t => {
        const state = await startWorker(t, 60000);
        state.child.kill(signal);
        await state.exited;
        assert.match(state.output, /no new work\nStopping now/);
        assert.match(state.output, /task handed back: WorkerStopped/);
    });
}

test('a Mac is kept awake until the worker ends, even if it is killed', {skip: process.platform !== 'darwin'}, async t => {
    const {child, exited} = await startWorker(t, 60000);
    const findCaffeinate = () => {
        try {
            return execFileSync('pgrep', ['-f', `caffeinate -i -w ${child.pid}$`], {encoding: 'utf8'}).trim();
        } catch {
            return '';
        }
    };
    const pid = await until(findCaffeinate);
    assert.match(execFileSync('pmset', ['-g', 'assertions'], {encoding: 'utf8'}), new RegExp(`pid ${pid}\\(caffeinate\\).*PreventUserIdleSystemSleep`));
    child.kill('SIGKILL');
    await exited;
    await until(() => !findCaffeinate());
});

// Ends with a file call that never returns.
const stuckWorker = `
const fs = require('node:fs');
const {trackDriveCall} = require('./src/common/drives');
const {handleEarlyStopSignals} = require('./src/workers/shutdown');
handleEarlyStopSignals(async () => {
    await new Promise(resolve => setTimeout(resolve, 200));
    console.log('cleaned up');
});
if (process.argv[1]) void trackDriveCall(() => fs.promises.open(process.argv[1]));
setInterval(() => {}, 1000);
console.log('ready');
`;

for (const [name, hangs] of [
    ['a stop during startup cleans up first, though npm passes Ctrl+C on twice', false],
    ['a file call that never returns does not keep a stopped worker open', true],
]) {
    test(name, async t => {
        const drive = makeDrive(t);
        const pipe = path.join(path.dirname(drive.files), 'hang');
        const child = spawn(process.execPath, ['--require', 'ts-node/register', '-e', stuckWorker, ...(hangs ? [pipe] : [])], {
            cwd: path.join(__dirname, '..'),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        t.after(() => child.kill('SIGKILL'));
        let output = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', data => (output += data));
        const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve(signal ?? code)));
        await until(() => output.includes('ready'));
        child.kill('SIGINT');
        await delay(100);
        child.kill('SIGINT');
        assert.equal(await Promise.race([exited, delay(10_000, 'still open')]), hangs ? 'SIGKILL' : 1);
        assert.match(output, hangs ? /Stopping\.\ncleaned up\nA drive doesn't answer/ : /Stopping\.\ncleaned up\n$/);
    });
}
