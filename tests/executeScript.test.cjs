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
    const logs = [];
    t.mock.method(console, 'log', message => logs.push(message));
    const env = new MockActivityEnvironment();
    const script = {label: 'seed', name: 'test.sh', text: `cd "$EXEC_DIR"\n${body}\n`, execPath};
    const start = ({args = [], variables = {}} = {}) => env.run(executeScript, {...script, args, variables}, ORIGIN);
    const readPid = name => until(() => fs.existsSync(path.join(execPath, name)) && Number(fs.readFileSync(path.join(execPath, name), 'utf8')));
    return {env, execPath, logs, readPid, start};
}

test('a script gets its options, what it runs for and two folders, and no input', async t => {
    process.env.FRAME = 'from the worker';
    t.after(() => delete process.env.FRAME);
    const f = fixture(t, 'cat > input.txt; printf "%s|" "$@" "$SEED" "$FRAME" "$EXEC_DIR" "$TEMP_DIR" > told.txt; ls -A "$TEMP_DIR" > temp.txt');
    await f.start({args: ['mp4', 'two words'], variables: {SEED: 'a', FRAME: ''}});
    const read = name => fs.readFileSync(path.join(f.execPath, name), 'utf8');
    const [tempPath, ...told] = read('told.txt').split('|').slice(0, -1).reverse();
    assert.deepEqual(told.reverse(), ['mp4', 'two words', 'a', '', f.execPath]);
    assert.ok(tempPath.startsWith(WorkerRun.current.path), 'on this machine, where a crash is cleaned up');
    assert.equal(read('temp.txt') + read('input.txt'), '');
});

test('a script stops at the first command that fails', async t => {
    const f = fixture(t, 'false; touch went-on');
    await assert.rejects(f.start(), /exited with code 1/);
    assert.deepEqual(fs.readdirSync(f.execPath), []);
});

test('the copy of a script and its temporary files are gone when it ends, however it ends', async t => {
    const listCopies = () => fs.readdirSync(WorkerRun.current.path).filter(name => name.startsWith('script-'));
    await fixture(t, 'touch "$TEMP_DIR/big"').start();
    await assert.rejects(fixture(t, 'touch "$TEMP_DIR/big"; exit 1').start());
    const f = fixture(t, 'touch "$TEMP_DIR/big"; echo $$ > script; sleep 60');
    const rejection = assert.rejects(f.start(), CancelledFailure);
    await f.readPid('script');
    assert.equal(listCopies().length, 1);
    f.env.cancel();
    await rejection;
    assert.deepEqual(listCopies(), []);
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
    assert.match(failing.logs.at(-1), /FAILED {2}test: script test\.sh for seed, after 0s\n {10}Script exited with code 3\. Error output: disk is full\n/);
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
