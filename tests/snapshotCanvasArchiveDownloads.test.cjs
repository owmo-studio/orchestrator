const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const vm = require('node:vm');
const {setImmediate: flush} = require('node:timers/promises');
const {CancelledFailure, Context} = require('@temporalio/activity');
const JSZip = require('jszip');
const {RENDER_TIMEOUT_MS} = require('../src/constants');
const {BrowserManager} = require('../src/managers/browser.manager');
const {snapshotCanvasArchiveDownloads} = require('../src/activities/snapshotCanvasArchiveDownloads');

const {makePng} = require('./helpers/png.cjs');

const finalCanvas = makePng(640, 480);
const done = {type: 'status', data: 'done'};

function fakeWindow(top) {
    const events = new EventEmitter();
    const window = {
        origin: 'https://art.test',
        addEventListener: events.on.bind(events),
        removeEventListener: events.off.bind(events),
    };
    window.top = top ?? window;
    function post(data, overrides) {
        events.emit('message', {isTrusted: true, origin: window.origin, source: window, data, ...overrides});
    }
    return {window, post, events};
}

// Run the actual injected listener and page.evaluate callbacks in a separate JS realm.
function fixture(t, onNavigate = () => {}) {
    t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval']});
    const outputRootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-render-test-'));
    t.after(() => fs.rmSync(outputRootPath, {recursive: true, force: true}));
    const activity = new AbortController();
    const noop = () => {};
    t.mock.method(Context, 'current', () => ({
        cancellationSignal: activity.signal,
        log: {info: noop, warn: noop, error: noop},
        heartbeat: noop,
    }));
    const browser = new EventEmitter();
    const page = new EventEmitter();
    const client = new EventEmitter();
    const main = fakeWindow();
    const child = fakeWindow(main.window);
    const state = {
        captures: 0,
        closes: 0,
        detached: 0,
        disconnected: 0,
        releases: 0,
        restarts: [],
        dataURL: 'data:image/png;base64,' + finalCanvas.toString('base64'),
    };
    const document = {
        querySelector(selector) {
            assert.equal(selector, 'canvas');
            state.captures++;
            return {
                width: 640,
                height: 480,
                toDataURL: format => {
                    assert.equal(format, 'image/png');
                    return state.dataURL;
                },
            };
        },
    };
    const run = (fn, window) => vm.runInNewContext('(' + fn.toString() + ')()', {window, document});
    let inject;
    page.evaluateOnNewDocument = async fn => {
        inject = fn;
    };
    page.evaluate = async fn => run(fn, main.window);
    page.setCacheEnabled = async () => {};
    page.setViewport = async () => {};
    page.goto = async url => {
        state.config = JSON.parse(new URL(url).searchParams.get('config'));
        run(inject, child.window);
        run(inject, main.window);
        onNavigate(main.post);
    };
    page.isClosed = () => state.closes > 0;
    page.close = async () => {
        state.closes++;
        page.emit('close');
    };
    client.send = async (method, options) => {
        assert.equal(method, 'Browser.setDownloadBehavior');
        state.downloadPath = options.downloadPath;
    };
    client.detach = async () => {
        state.detached++;
    };
    browser.target = () => ({createCDPSession: async () => client});
    browser.newPage = async () => page;
    browser.disconnect = async () => {
        state.disconnected++;
        browser.emit('disconnected');
    };
    t.mock.method(BrowserManager, 'getConnectedBrowser', async () => browser);
    t.mock.method(BrowserManager, 'markCaptureEnd', async () => {
        state.releases++;
    });
    const restart = t.mock.method(BrowserManager, 'requestRestart', async reason => {
        state.restarts.push(reason);
    });
    const start = overrides =>
        snapshotCanvasArchiveDownloads({
            url: main.window.origin,
            seed: 'seed',
            uuid: 'test',
            captureType: 'capture',
            width: 640,
            height: 480,
            devicePixelRatio: 1,
            frame: {index: 2, fps: 24, padding: 3, isPadded: true},
            timeout: 10000,
            outputRootPath,
            ...overrides,
        });
    const tick = async ms => {
        t.mock.timers.tick(ms);
        await flush();
    };
    const begin = (guid = 'guid-1', suggestedFilename = 'drawing.svg') => client.emit('Browser.downloadWillBegin', {guid, suggestedFilename});
    function complete(guid = 'guid-1') {
        fs.writeFileSync(path.join(state.downloadPath, guid), 'export-' + guid);
        client.emit('Browser.downloadProgress', {guid, state: 'completed'});
    }
    function assertCleanup(restarts = []) {
        assert.deepEqual(state.restarts, restarts);
        assert.equal(state.closes, 1);
        assert.equal(state.detached, 1);
        assert.equal(state.disconnected, 1);
        assert.equal(state.releases, 1);
        assert.equal(client.listenerCount('Browser.downloadProgress'), 0);
        assert.equal(client.listenerCount('Browser.downloadWillBegin'), 0);
    }
    function assertNoOutput() {
        assert.deepEqual(fs.readdirSync(outputRootPath), []);
        assert.equal(state.captures, 0);
    }
    return {start, tick, begin, complete, main, child, page, client, state, activity, restart, outputRootPath, assertCleanup, assertNoOutput};
}

test('an immediate done captures the retained final canvas once, with no archive', async t => {
    const f = fixture(t, post => {
        post(done);
        post({type: 'status', data: 'error', message: 'late'});
    });
    const result = f.start();
    await flush();
    await f.tick(100);
    const {archive, screenshot} = await result;
    assert.equal(archive, '');
    assert.equal(path.basename(screenshot), 'seed.002.png');
    assert.deepEqual(fs.readFileSync(screenshot), finalCanvas);
    assert.equal(f.state.captures, 1);
    assert.equal(f.state.config.fitMode, 'exact');
    assert.equal(f.state.config.keepCanvasOnDestroy, true);
    f.assertCleanup();
});

test('done waits for CDP completion and archives each file under its output name', async t => {
    const f = fixture(t);
    const result = f.start();
    await flush();
    f.begin();
    f.main.post(done);
    await flush();
    await f.tick(100);
    await f.tick(1000);
    assert.equal(f.state.captures, 0);
    f.begin('guid-2', 'second.svg');
    f.complete();
    await flush();
    assert.equal(f.state.captures, 0);
    f.complete('guid-2');
    const {archive, screenshot} = await result;
    assert.equal(path.basename(archive), 'seed.002.zip');
    const zip = await JSZip.loadAsync(fs.readFileSync(archive));
    assert.equal(await zip.file('seed.drawing.svg').async('string'), 'export-guid-1');
    assert.equal(await zip.file('seed.second.svg').async('string'), 'export-guid-2');
    assert.deepEqual(fs.readdirSync(f.outputRootPath).sort(), [screenshot, archive].map(file => path.basename(file)).sort());
    f.assertCleanup();
});

test('foreign, unrelated and malformed events leave the listener waiting for a valid payload', async t => {
    const f = fixture(t);
    const result = f.start();
    await flush();
    assert.equal(f.child.events.listenerCount('message'), 0);
    f.main.post(done, {source: f.child.window});
    f.main.post(done, {origin: 'https://wrong.test'});
    f.main.post(done, {isTrusted: false});
    for (const invalid of [null, 'done', {type: 'progress', data: 'done'}, {type: 'status', data: 'ready'}, {type: 'status', data: 'error', message: 1}]) {
        f.main.post(invalid);
    }
    await f.tick(2000);
    assert.equal(f.main.events.listenerCount('message'), 1);
    assert.equal(f.state.captures, 0);
    f.main.post({...done, extra: 'discard'});
    assert.equal(JSON.stringify(await f.main.window.owmoRenderStatus), JSON.stringify(done));
    await flush();
    await f.tick(100);
    await result;
    f.assertCleanup();
});

for (const [name, trigger, expected, restarts] of [
    [
        'renderer error with caught run rejection',
        f => f.main.post({type: 'status', data: 'error', message: 'Target closed in artwork'}),
        /Target closed in artwork/,
        [],
    ],
    ['renderer cancellation', f => f.main.post({type: 'status', data: 'cancelled'}), /Renderer cancelled/, []],
    ['page script failure', f => f.page.emit('pageerror', new Error('draw failed')), /Artwork page error: draw failed/, []],
    ['page crash', f => f.page.emit('error', new Error('boom')), /Page crashed/, ['recoverable-browser-error']],
    ['unexpected target close', f => f.page.emit('close'), /Target closed/, ['recoverable-browser-error']],
    ['render deadline', f => f.tick(10000), /render-complete wait exceeded render timeout/, ['recoverable-browser-error']],
]) {
    test(name + ' skips capture and publication', async t => {
        const f = fixture(t);
        const rejection = assert.rejects(f.start(), error => !(error instanceof CancelledFailure) && expected.test(error.message));
        await flush();
        f.begin();
        f.complete();
        await trigger(f);
        f.main.post(done);
        await rejection;
        f.assertNoOutput();
        f.assertCleanup(restarts);
    });
}

test('Temporal cancellation wins over a late done while a browser restart is pending', async t => {
    const f = fixture(t);
    let finishRestart;
    f.restart.mock.mockImplementation(reason => {
        f.state.restarts.push(reason);
        return new Promise(resolve => {
            finishRestart = resolve;
        });
    });
    const cancelled = new CancelledFailure('activity cancelled');
    const rejection = assert.rejects(f.start(), error => error === cancelled);
    await flush();
    f.begin();
    f.activity.abort(cancelled);
    f.complete();
    f.main.post(done);
    await rejection;
    f.assertNoOutput();
    f.assertCleanup(['activity-cancelled']);
    finishRestart();
});

test('Temporal cancellation during final cleanup preserves the previous PNG and ZIP', async t => {
    const f = fixture(t);
    const existing = ['seed.002.png', 'seed.002.zip'];
    for (const filename of existing) fs.writeFileSync(path.join(f.outputRootPath, filename), 'previous render');
    const close = f.page.close;
    f.page.close = async () => {
        f.activity.abort(new CancelledFailure('activity cancelled'));
        await close();
    };
    const rejection = assert.rejects(f.start(), CancelledFailure);
    await flush();
    f.begin();
    f.complete();
    f.main.post(done);
    await flush();
    await f.tick(100);
    await f.tick(1000);
    await rejection;
    for (const filename of existing) assert.equal(fs.readFileSync(path.join(f.outputRootPath, filename), 'utf8'), 'previous render');
    assert.deepEqual(fs.readdirSync(f.outputRootPath).sort(), existing);
    f.assertCleanup(['activity-cancelled']);
});

for (const [name, dataURL, expected] of [
    ['an empty PNG', 'data:,', /no image for the 640 × 480 px canvas/],
    ['a truncated PNG', 'data:image/png;base64,' + finalCanvas.subarray(0, -20).toString('base64'), /incomplete PNG/],
    ['a PNG of another size', 'data:image/png;base64,' + makePng(320, 240).toString('base64'), /is 320 × 240 px/],
]) {
    test(name + ' fails the capture and keeps the previous files', async t => {
        const f = fixture(t);
        f.state.dataURL = dataURL;
        const existing = ['seed.002.png', 'seed.002.zip'];
        for (const filename of existing) fs.writeFileSync(path.join(f.outputRootPath, filename), 'previous render');
        const rejection = assert.rejects(f.start(), expected);
        await flush();
        f.begin();
        f.complete();
        f.main.post(done);
        await flush();
        await f.tick(100);
        await f.tick(1000);
        await rejection;
        assert.deepEqual(fs.readdirSync(f.outputRootPath).sort(), existing);
        for (const filename of existing) assert.equal(fs.readFileSync(path.join(f.outputRootPath, filename), 'utf8'), 'previous render');
        f.assertCleanup();
    });
}

test('a canceled download fails the activity independently of Temporal cancellation', async t => {
    const f = fixture(t);
    const rejection = assert.rejects(f.start(), error => !(error instanceof CancelledFailure) && /Download canceled/.test(error.message));
    await flush();
    f.begin();
    f.client.emit('Browser.downloadProgress', {guid: 'guid-1', state: 'canceled'});
    f.main.post(done);
    await rejection;
    f.assertNoOutput();
    f.assertCleanup();
});

test('download timeout after done skips capture and closes the page', async t => {
    const f = fixture(t);
    const rejection = assert.rejects(f.start(), /download wait exceeded render timeout/);
    await flush();
    f.begin();
    f.main.post(done);
    await flush();
    await f.tick(100);
    await f.tick(1000);
    await f.tick(8900);
    await rejection;
    f.assertNoOutput();
    f.assertCleanup(['recoverable-browser-error']);
});

test('cleanup failure requests a restart and preserves the original renderer error', async t => {
    const f = fixture(t, post => post({type: 'status', data: 'error', message: 'export failed'}));
    f.page.close = async () => {
        f.state.closes++;
        throw new Error('Target closed');
    };
    await assert.rejects(f.start(), /export failed/);
    f.assertNoOutput();
    f.assertCleanup(['recoverable-browser-error']);
});

const HOUR = 60 * 60 * 1000;
for (const [captureType, limit] of [
    ['capture', 8 * HOUR],
    ['captureHeavy', RENDER_TIMEOUT_MS],
]) {
    test(`${captureType} stops at its own render limit`, async t => {
        const f = fixture(t);
        const result = f.start({captureType, timeout: RENDER_TIMEOUT_MS});
        let settled = false;
        const rejection = assert.rejects(result, new RegExp(`exceeded render timeout of ${limit}ms`)).then(() => {
            settled = true;
        });
        await flush();
        await f.tick(limit - 1);
        assert.equal(settled, false);
        await f.tick(1);
        await rejection;
        f.assertNoOutput();
    });
}
