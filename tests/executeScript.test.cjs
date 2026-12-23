const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {CancelledFailure} = require('@temporalio/activity');
const {MockActivityEnvironment} = require('@temporalio/testing');
const {executeScript} = require('../src/activities/executeScript');
const {WorkerRun} = require('../src/workers/workerRun');
const {ORIGIN} = require('./helpers/jobs.cjs');
const {isRunning, until} = require('./helpers/until.cjs');

function fixture(t, body) {
    const execPath = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-script-test-'));
    t.after(() => fs.rmSync(execPath, {recursive: true, force: true}));
    const scriptPath = path.join(execPath, 'test.sh');
    fs.writeFileSync(scriptPath, `#!/bin/bash\ncd "$1"\n${body}\n`);
    const logs = [];
    t.mock.method(console, 'log', message => logs.push(message));
    const env = new MockActivityEnvironment();
    const start = args => env.run(executeScript, {label: 'seed', script: {path: scriptPath}, execPath, args}, ORIGIN);
    const readPid = name => until(() => fs.existsSync(path.join(execPath, name)) && Number(fs.readFileSync(path.join(execPath, name), 'utf8')));
    return {env, execPath, logs, readPid, start};
}

test('a script gets its folder and arguments, and no input', async t => {
    const f = fixture(t, 'cat > input.txt; printf "%s|" "$@" > args.txt');
    await f.start(['frame', 'post']);
    assert.equal(fs.readFileSync(path.join(f.execPath, 'args.txt'), 'utf8'), `${f.execPath}|frame|post|`);
    assert.equal(fs.readFileSync(path.join(f.execPath, 'input.txt'), 'utf8'), '');
});

test('a script shows when it starts and ends, and its output only in a failure', async t => {
    const working = fixture(t, 'echo "frame 1"; echo "frame 2" >&2');
    await working.start();
    assert.deepEqual(
        working.logs.map(line => line.slice(10)),
        ['test: script test.sh for seed started', 'test: script test.sh for seed done in 0s'],
    );
    t.mock.restoreAll();
    const failing = fixture(t, 'echo "disk is full" >&2; exit 3');
    await assert.rejects(failing.start(), /Script exited with code 3. Error output: disk is full/);
    assert.match(failing.logs.at(-1), /test: script test\.sh for seed failed after 0s, run 1 of 3: Script exited with code 3\. Error output: disk is full$/);
});

test('a long error output keeps its end', async t => {
    const f = fixture(t, 'head -c 300000 /dev/zero | tr "\\0" x >&2; echo "the cause" >&2; exit 1');
    await assert.rejects(f.start(), err => err.message.length === 2000 && err.message.endsWith('the cause\n') && err.stack.length < 4000);
});

test('cancelling stops the script and every process it started', async t => {
    const f = fixture(t, '(sleep 60 & echo $! > grandchild; wait) & sleep 60 & echo $! > child; echo $$ > script; wait');
    const rejection = assert.rejects(f.start(), CancelledFailure);
    const pids = await Promise.all(['script', 'child', 'grandchild'].map(f.readPid));
    assert.ok(pids.every(isRunning));
    const started = Date.now();
    f.env.cancel();
    await rejection;
    assert.ok(Date.now() - started < 4000, 'a script that stops when asked is not kept waiting');
    assert.deepEqual(pids.filter(isRunning), []);
});

test('a script that ignores the stop signal is force-stopped after 5 seconds', async t => {
    const f = fixture(t, 'trap "" TERM; echo $$ > script; bash -c \'trap "" TERM; echo $$ > child; while :; do sleep 0.1; done\'');
    const rejection = assert.rejects(f.start(), CancelledFailure);
    const pids = await Promise.all(['script', 'child'].map(f.readPid));
    const started = Date.now();
    f.env.cancel();
    await rejection;
    assert.ok(Date.now() - started >= 4900, 'it gets 5 seconds to stop');
    assert.deepEqual(pids.filter(isRunning), []);
});

test('a failed script leaves nothing running', async t => {
    const f = fixture(t, 'sleep 60 >/dev/null 2>&1 & echo $! > child; exit 1');
    await assert.rejects(f.start(), /exited with code 1/);
    assert.equal(isRunning(await f.readPid('child')), false);
});

test('a program that starts its own process group is stopped too', async t => {
    const f = fixture(t, "set -m; bash -c 'echo $$ > child; sleep 60 & echo $! > grandchild; wait' & echo $$ > script; wait");
    const rejection = assert.rejects(f.start(), CancelledFailure);
    const pids = await Promise.all(['script', 'child', 'grandchild'].map(f.readPid));
    f.env.cancel();
    await rejection;
    assert.deepEqual(pids.filter(isRunning), []);
});

test('a script that keeps starting programs is fully force-stopped', async t => {
    const f = fixture(t, 'trap "" TERM; echo $$ > script; while :; do sleep 0.01 & sleep 0.005; done');
    const rejection = assert.rejects(f.start(), CancelledFailure);
    const pid = await f.readPid('script');
    f.env.cancel();
    await rejection;
    assert.throws(() => process.kill(-pid, 0), {code: 'ESRCH'});
    assert.ok(!f.logs.some(line => line.includes('could not be stopped')));
});

test('a failed script does not wait for a program it left running', async t => {
    const f = fixture(t, 'sleep 60 & echo $! > child; echo "no space left" >&2; exit 1');
    const started = Date.now();
    await assert.rejects(f.start(), /code 1. Error output: no space left/);
    assert.ok(Date.now() - started < 4000);
    assert.equal(isRunning(await f.readPid('child')), false);
});

test('a running script keeps sending heartbeats', async t => {
    const f = fixture(t, 'sleep 5');
    let heartbeats = 0;
    f.env.on('heartbeat', () => heartbeats++);
    await f.start();
    assert.equal(heartbeats, 2);
});

test('a finished script leaves no record behind', async t => {
    await fixture(t, 'true').start();
    assert.deepEqual(fs.readdirSync(path.join(WorkerRun.current.path, 'script')), []);
});

test('a script that cannot be recorded is stopped, and fails', async t => {
    const f = fixture(t, 'echo $$ > script; sleep 60');
    let pid;
    t.mock.method(WorkerRun.current, 'trackScript', scriptPid => {
        pid = scriptPid;
        throw new Error('disk is full');
    });
    await assert.rejects(f.start(), /disk is full/);
    assert.equal(isRunning(pid), false);
});

test('a script cancelled before it starts never runs', async t => {
    const f = fixture(t, 'touch ran');
    f.env.cancel();
    await assert.rejects(f.start(), CancelledFailure);
    assert.equal(fs.existsSync(path.join(f.execPath, 'ran')), false);
});
