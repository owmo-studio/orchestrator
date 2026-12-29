const assert = require('node:assert/strict');
const {test} = require('node:test');
const {Poller} = require('../src/window/poller');

const settle = () => new Promise(resolve => setImmediate(resolve));

function setUp(t) {
    t.mock.timers.enable({apis: ['setTimeout']});
    const questions = [];
    const poller = new Poller(() => new Promise((resolve, reject) => questions.push({resolve, reject})), 1000);
    const answer = async value => {
        questions.at(-1).resolve(value);
        await settle();
    };
    return {poller, questions, answer, tick: ms => t.mock.timers.tick(ms), value: () => poller.getState().value};
}

test('keeps the last answer while it is off, and asks again at once when it is back on', async t => {
    const {poller, questions, answer, tick, value} = setUp(t);
    poller.start();
    await answer('first');
    poller.stop();
    tick(60_000);
    assert.equal(questions.length, 1);
    poller.start();
    assert.equal(value(), 'first');
    assert.equal(questions.length, 2);
    await answer('second');
    assert.equal(value(), 'second');
    tick(1000);
    assert.equal(questions.length, 3);
});

test('a slow answer counts even after it was turned off, and is never asked for twice', async t => {
    const {poller, questions, answer, value} = setUp(t);
    poller.start();
    poller.stop();
    poller.start();
    poller.stop();
    assert.equal(questions.length, 1);
    await answer('slow');
    assert.equal(value(), 'slow');
});

test('a refresh during a question asks once more after it', async t => {
    const {poller, questions, answer, value} = setUp(t);
    poller.refresh();
    poller.refresh();
    poller.refresh();
    assert.equal(questions.length, 1);
    await answer('before the change');
    assert.equal(questions.length, 2);
    await answer('after the change');
    assert.equal(value(), 'after the change');
    assert.equal(questions.length, 2);
});

test('keeps the last answer when a question fails, and tries again', async t => {
    const {poller, questions, answer, tick} = setUp(t);
    poller.start();
    await answer('known');
    tick(1000);
    questions.at(-1).reject(new Error('Could not reach the server'));
    await settle();
    const {value, error} = poller.getState();
    assert.deepEqual([value, error], ['known', 'Could not reach the server']);
    tick(1000);
    await answer('newer');
    assert.equal(poller.getState().error, undefined);
});
