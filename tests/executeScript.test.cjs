const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {CancelledFailure} = require('@temporalio/activity');
const {MockActivityEnvironment} = require('@temporalio/testing');
const {executeScript, stopRunningScripts} = require('../src/activities/executeScript');

function isRunning(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function until(condition, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = condition();
        if (value) return value;
        assert.ok(Date.now() < deadline, `timed out waiting for ${condition}`);
        await delay(20);
    }
}

function fixture(t, body) {
    const execPath = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-script-test-'));
    t.after(() => fs.rmSync(execPath, {recursive: true, force: true}));
    const scriptPath = path.join(execPath, 'test.sh');
    fs.writeFileSync(scriptPath, `#!/bin/bash\ncd "$1"\n${body}\n`);
    const logs = [];
    const record = message => logs.push(message);
    const env = new MockActivityEnvironment({}, {logger: {info: record, warn: record, error: record, debug: record, trace: record, log: record}});
    const start = args => env.run(executeScript, {label: 'test', script: {path: scriptPath}, execPath, args});
    const readPid = name => until(() => fs.existsSync(path.join(execPath, name)) && Number(fs.readFileSync(path.join(execPath, name), 'utf8')));
    return {env, execPath, logs, readPid, start};
}

test('a script gets its folder and arguments, and no input', async t => {
    const f = fixture(t, 'cat > input.txt; printf "%s|" "$@" > args.txt');
    await f.start(['frame', 'post']);
    assert.equal(fs.readFileSync(path.join(f.execPath, 'args.txt'), 'utf8'), `${f.execPath}|frame|post|`);
    assert.equal(fs.readFileSync(path.join(f.execPath, 'input.txt'), 'utf8'), '');
});

test('error output is logged while the script runs, and kept in the failure', async t => {
    const f = fixture(t, 'echo "disk is full" >&2; while [ ! -f finish ]; do sleep 0.05; done; exit 3');
    const result = f.start();
    const rejection = assert.rejects(result, /Script exited with code 3. Error output: disk is full/);
    await until(() => f.logs.some(line => line.includes('disk is full')));
    fs.writeFileSync(path.join(f.execPath, 'finish'), '');
    await rejection;
});

test('a long error output keeps its end', async t => {
    const f = fixture(t, 'head -c 300000 /dev/zero | tr "\\0" x >&2; echo "the cause" >&2; exit 1');
    await assert.rejects(f.start(), err => err.message.length < 11000 && err.message.endsWith('the cause\n'));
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
    assert.ok(!f.logs.some(line => line.includes('STOP_FAILED')));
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

test('stopping the worker stops its scripts', async t => {
    const f = fixture(t, 'sleep 60 & echo $! > child; echo $$ > script; wait');
    const rejection = assert.rejects(f.start(), /signal SIGTERM/);
    const pids = await Promise.all(['script', 'child'].map(f.readPid));
    await stopRunningScripts();
    await rejection;
    assert.deepEqual(pids.filter(isRunning), []);
});

test('a script cancelled before it starts never runs', async t => {
    const f = fixture(t, 'touch ran');
    f.env.cancel();
    await assert.rejects(f.start(), CancelledFailure);
    assert.equal(fs.existsSync(path.join(f.execPath, 'ran')), false);
});
