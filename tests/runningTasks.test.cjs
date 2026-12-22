const assert = require('node:assert/strict');
const {test} = require('node:test');
const {setImmediate: flush} = require('node:timers/promises');
const {CancelledFailure} = require('@temporalio/activity');
const {MockActivityEnvironment} = require('@temporalio/testing');
const {listRunningTasks, runTask, setServerCheck} = require('../src/workers/runningTasks');

function fixture(t) {
    t.mock.timers.enable({apis: ['setTimeout']});
    t.mock.method(console, 'warn', () => {});
    t.after(() => setServerCheck(async () => {}));
    const state = {reachable: false, checks: 0, heartbeats: 0, settled: false};
    setServerCheck(async () => {
        state.checks++;
        if (!state.reachable) throw new Error('unreachable');
    });
    const env = new MockActivityEnvironment();
    env.on('heartbeat', () => state.heartbeats++);
    const start = work => {
        const result = env.run(() => runTask('capture seed', work));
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
        assert.deepEqual(listRunningTasks(), ['capture seed (waiting for the server)']);
        state.reachable = true;
        t.mock.timers.tick(5000);
        await checked;
        assert.deepEqual(listRunningTasks(), []);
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
