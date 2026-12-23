const assert = require('node:assert/strict');
const {setImmediate: flush} = require('node:timers/promises');
const {test} = require('node:test');
const {COUNT_AGE_MS, SharedSlot, TURN_MS} = require('../src/workers/sharedSlot');
const {GatedSlot} = require('../src/workers/slots');

const QUEUES = ['dedicated', 'general'];
const isBusy = err => err.type === 'WorkerBusy';

// `waiting` lists the queues that the server says have waiting tasks.
function fixture(t, queues = QUEUES) {
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1_000_000});
    const f = {waiting: [], asked: []};
    f.answer = async queue => f.waiting.includes(queue);
    f.slot = new SharedSlot(queues, queue => {
        f.asked.push(queue);
        return f.answer(queue);
    });
    f.listOpen = () => queues.filter(queue => f.slot.getGate(queue).isOpen());
    // Starts a task, and gives back a function that ends it.
    f.begin = queue => {
        let end;
        const done = f.slot.run(queue, () => new Promise(resolve => (end = resolve)));
        return async () => {
            end();
            await done;
            await flush();
        };
    };
    return f;
}

test('only one task runs at a time, whichever queue it comes from', async t => {
    const f = fixture(t);
    const end = f.begin('general');
    assert.deepEqual(f.listOpen(), []);
    for (const queue of QUEUES) await assert.rejects(f.slot.run(queue, assert.fail), isBusy);
    await end();
    assert.equal(await f.slot.run('dedicated', async () => 'result'), 'result');
    await assert.rejects(
        f.slot.run('general', async () => {
            throw new Error('broken frame');
        }),
        /broken frame/,
    );
    assert.equal(await f.slot.run('general', async () => 'next'), 'next');
});

test('the most important queue with waiting tasks opens first, then all of them', async t => {
    const f = fixture(t);
    assert.deepEqual(f.listOpen(), []);
    f.slot.start();
    await flush();
    assert.deepEqual(f.listOpen(), ['general'], 'nothing dedicated is waiting');
    t.mock.timers.tick(TURN_MS);
    assert.deepEqual(f.listOpen(), QUEUES);

    f.waiting = QUEUES;
    await f.begin('general')();
    assert.deepEqual(f.listOpen(), ['dedicated']);
    t.mock.timers.tick(TURN_MS - 1);
    assert.deepEqual(f.listOpen(), ['dedicated']);
    t.mock.timers.tick(1);
    assert.deepEqual(f.listOpen(), QUEUES, 'the count was wrong, so general work carries on');
});

test("a task that was handed back goes next, even if the server doesn't count it yet", async t => {
    const f = fixture(t);
    const end = f.begin('general');
    await assert.rejects(f.slot.run('dedicated', assert.fail), isBusy);
    t.mock.timers.tick(COUNT_AGE_MS - 1);
    await end();
    assert.deepEqual([f.listOpen(), f.asked], [['dedicated'], []]);

    // By now the server knows, so its count decides. The job may have been cancelled.
    const endNext = f.begin('general');
    t.mock.timers.tick(1);
    await endNext();
    assert.deepEqual([f.listOpen(), f.asked], [['general'], ['dedicated']]);
});

test('a server that gives no answer counts as having waiting tasks', async t => {
    const f = fixture(t);
    f.answer = async () => Promise.reject(new Error('no answer'));
    await f.begin('general')();
    assert.deepEqual(f.listOpen(), ['dedicated']);
});

test('an answer or a turn from before the current task changes nothing', async t => {
    const f = fixture(t);
    let answer;
    f.answer = () => new Promise(resolve => (answer = resolve));
    f.slot.start();
    // It comes from a question to the server that was still open.
    const end = f.begin('dedicated');
    answer(false);
    await flush();
    assert.deepEqual(f.listOpen(), []);

    f.answer = async () => false;
    await end();
    assert.deepEqual(f.listOpen(), ['general']);
    f.begin('general');
    t.mock.timers.tick(TURN_MS);
    assert.deepEqual(f.listOpen(), []);
});

test('a worker with one queue never asks, and the order of the queues is up to the profile', async t => {
    const single = fixture(t, ['general']);
    single.slot.start();
    await flush();
    assert.deepEqual([single.listOpen(), single.asked], [['general'], []]);
    t.mock.timers.reset();

    const reversed = fixture(t, ['general', 'dedicated']);
    reversed.waiting = QUEUES;
    reversed.slot.start();
    await flush();
    assert.deepEqual(reversed.listOpen(), ['general']);
});

test('a slot is given out only while its queue is open, and a stopping worker stops waiting for it', async t => {
    const f = fixture(t);
    const [dedicated, general] = QUEUES.map(queue => new GatedSlot(f.slot.getGate(queue)));
    const stop = new AbortController();
    const given = [];
    const stopped = assert.rejects(dedicated.reserveSlot({}, stop.signal).then(() => given.push('dedicated')));
    const reserved = general.reserveSlot({}, stop.signal).then(() => given.push('general'));
    await flush();
    assert.deepEqual([given, general.tryReserveSlot()], [[], null]);
    f.slot.start();
    await reserved;
    assert.deepEqual([given, dedicated.tryReserveSlot()], [['general'], null]);
    stop.abort();
    await stopped;
    await assert.rejects(dedicated.reserveSlot({}, stop.signal));

    // A queue has one slot, even while it's open.
    assert.equal(general.tryReserveSlot(), null);
    const next = general.reserveSlot({}, new AbortController().signal).then(() => given.push('next'));
    await flush();
    assert.deepEqual(given, ['general']);
    general.releaseSlot();
    await next;
    assert.deepEqual(given, ['general', 'next']);
});
