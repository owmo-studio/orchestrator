const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {test} = require('node:test');
const {setImmediate: flush} = require('node:timers/promises');
const ps = require('ps-node');
const puppeteer = require('puppeteer').default;
const logging = require('../src/common/logging');
const {BrowserManager} = require('../src/managers/browser.manager');

test('shutdown escalates a hung browser close to SIGTERM and then SIGKILL', async t => {
    t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval']});
    const child = Object.assign(new EventEmitter(), {pid: 12345});
    const browser = new EventEmitter();
    browser.process = () => child;
    browser.wsEndpoint = () => 'ws://fake-browser';
    browser.close = t.mock.fn(() => new Promise(() => {}));
    t.mock.method(puppeteer, 'launch', async () => browser);
    t.mock.method(logging, 'logProcessEvent', () => {});
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'warn', () => {});

    let running = true;
    const kill = t.mock.method(process, 'kill', (_pid, signal) => {
        if (signal === 'SIGKILL') running = false;
        return true;
    });
    t.mock.method(ps, 'lookup', (_query, callback) => callback(null, running ? [child] : []));

    await BrowserManager.init();
    const shutdown = BrowserManager.shutdown();
    assert.equal(browser.close.mock.callCount(), 1);
    t.mock.timers.tick(4999);
    await flush();
    assert.equal(kill.mock.callCount(), 0);
    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(
        kill.mock.calls.map(call => call.arguments),
        [[child.pid, 'SIGTERM']],
    );
    t.mock.timers.tick(5000);
    await shutdown;
    assert.deepEqual(
        kill.mock.calls.map(call => call.arguments),
        [
            [child.pid, 'SIGTERM'],
            [child.pid, 'SIGKILL'],
        ],
    );
});
