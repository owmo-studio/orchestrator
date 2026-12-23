const assert = require('node:assert/strict');
const {test} = require('node:test');
const {setImmediate: flush} = require('node:timers/promises');
const {CancelledFailure} = require('@temporalio/activity');
const {MockActivityEnvironment} = require('@temporalio/testing');
const {confirmWanted, describeRunningTasks, runTask, setServer} = require('../src/workers/runningTasks');
const {ORIGIN} = require('./helpers/jobs.cjs');

function fixture(t) {
    t.mock.timers.enable({apis: ['setTimeout']});
    t.mock.method(console, 'warn', () => {});
    t.after(() => setServer({ping: async () => {}, isWanted: async () => true}));
    const state = {reachable: false, wanted: true, checks: 0, heartbeats: 0, settled: false};
    const ping = async () => {
        state.checks++;
        if (!state.reachable) throw new Error('unreachable');
    };
    setServer({ping, isWanted: () => ping().then(() => state.wanted)});
    const env = new MockActivityEnvironment();
    env.on('heartbeat', () => state.heartbeats++);
    const start = work => {
        const result = env.run(() => runTask({...ORIGIN, label: 'capture seed'}, work));
        const settle = () => (state.settled = true);
        result.then(settle, settle);
        return result;
    };
    return {env, start, state};
}

for (const [name, work, check] of [
    [
        'result',
        async () => ({file: 'a.png'}),
        async result => {
            const {file, machine, startedAt, finishedAt} = await result;
            assert.equal(file, 'a.png');
            assert.ok(machine && startedAt <= finishedAt);
        },
    ],
    [
        'failure',
        async () => {
            throw new Error('artwork failed');
        },
        result => assert.rejects(result, /artwork failed/),
    ],
]) {
    test(`a ${name} is kept until the server can be reached`, async t => {
        const {start, state} = fixture(t);
        const checked = check(start(work));
        await flush();
        for (let i = 0; i < 10; i++) {
            t.mock.timers.tick(5000);
            await flush();
        }
        assert.equal(state.settled, false);
        assert.equal(state.checks, 11);
        assert.equal(state.heartbeats, 11);
        assert.deepEqual(describeRunningTasks(), ['capture seed (waiting for the server)']);
        state.reachable = true;
        t.mock.timers.tick(5000);
        await checked;
        assert.deepEqual(describeRunningTasks(), []);
    });
}

test('a cancelled task does not wait for the server', async t => {
    const {env, start} = fixture(t);
    const rejection = assert.rejects(
        start(signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))),
        CancelledFailure,
    );
    env.cancel();
    await rejection;
});

test('a finished file waits for the server, and is dropped if its job ended in the meantime', async t => {
    const {start, state} = fixture(t);
    let confirmed = 0;
    const work = async (signal, task) => {
        await confirmWanted(task, signal);
        confirmed++;
    };
    const kept = start(work);
    await flush();
    assert.deepEqual(describeRunningTasks(), ['capture seed (waiting for the server)']);
    state.reachable = true;
    t.mock.timers.tick(5000);
    await kept;
    assert.equal(confirmed, 1);
    state.wanted = false;
    await assert.rejects(start(work), CancelledFailure);
    assert.equal(confirmed, 1);
});
