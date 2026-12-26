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
const {MAX_RENDER_DURATION_MS} = require('../src/constants');
const {Chrome} = require('../src/capture/chrome');
const {WorkerRun} = require('../src/workers/workerRun');
const {snapshotCanvasArchiveDownloads} = require('../src/activities/snapshotCanvasArchiveDownloads');

const {describeRunningTasks} = require('../src/workers/runningTasks');
const {ORIGIN} = require('./helpers/jobs.cjs');
const {makePng} = require('./helpers/png.cjs');

// Copies use the real disk, which takes a moment that mocked timers don't show.
async function waitUntil(condition) {
    const deadline = performance.now() + 5000;
    while (!condition()) {
        assert.ok(performance.now() < deadline, `timed out waiting for ${condition}`);
        await flush();
    }
}
async function tickUntil(f, result) {
    let settled = false;
    result.finally(() => (settled = true)).catch(() => {});
    const deadline = performance.now() + 5000;
    while (!settled && performance.now() < deadline) await f.tick(50);
    return result;
}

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
        heartbeat: details => state.heartbeats.push(details),
        info: {workflowExecution: {workflowId: 'job/s1-f2'}},
    }));
    const browser = new EventEmitter();
    const page = new EventEmitter();
    const client = new EventEmitter();
    const main = fakeWindow();
    const child = fakeWindow(main.window);
    const state = {
        captures: 0,
        heartbeats: [],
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
    class EventTarget {}
    class HTMLElement extends EventTarget {}
    class HTMLAnchorElement extends HTMLElement {}
    const run = (fn, window) => vm.runInNewContext('(' + fn.toString() + ')()', {window, document, EventTarget, HTMLElement, HTMLAnchorElement});
    const injected = [];
    page.evaluateOnNewDocument = async fn => {
        injected.push(fn);
    };
    page.evaluate = async fn => run(fn, main.window);
    page.setCacheEnabled = async () => {};
    page.setViewport = async () => {};
    page.goto = async url => {
        state.config = JSON.parse(new URL(url).searchParams.get('config'));
        for (const window of [child.window, main.window]) for (const fn of injected) run(fn, window);
        onNavigate(main.post);
    };
    client.send = async (method, options) => {
        assert.equal(method, 'Browser.setDownloadBehavior');
        state.downloadPath = options.downloadPath;
    };
    browser.target = () => ({createCDPSession: async () => client});
    browser.newPage = async () => page;
    t.mock.method(Chrome.prototype, 'launch', async () => browser);
    const close = t.mock.method(Chrome.prototype, 'close', async () => {
        state.closes++;
        // Closing Chrome closes its page and connection too.
        page.emit('close');
        browser.emit('disconnected');
        return 'closed';
    });
    const start = overrides =>
        snapshotCanvasArchiveDownloads(
            {
                url: main.window.origin,
                seed: 'seed',
                uuid: 'test',
                tag: 'general',
                width: 640,
                height: 480,
                devicePixelRatio: 1,
                frame: {index: 2, fps: 24, padding: 3, isPadded: true},
                timeout: 10000,
                outputRootPath,
                ...overrides,
            },
            ORIGIN,
        );
    const tick = async ms => {
        t.mock.timers.tick(ms);
        await flush();
    };
    const untilLoaded = async () => {
        await waitUntil(() => state.config);
        await flush();
    };
    const begin = (guid = 'guid-1', suggestedFilename = 'drawing.svg') => client.emit('Browser.downloadWillBegin', {guid, suggestedFilename});
    function complete(guid = 'guid-1') {
        fs.writeFileSync(path.join(state.downloadPath, guid), 'export-' + guid);
        client.emit('Browser.downloadProgress', {guid, state: 'completed'});
    }
    function assertCleanup() {
        assert.equal(state.closes, 1);
        assert.ok(!fs.readdirSync(outputRootPath).some(name => name.startsWith('.capture-')), 'no unfinished copy is left');
        assert.ok(!fs.readdirSync(WorkerRun.current.path).some(name => name.startsWith('capture-')), 'the local files are removed');
    }
    function assertNoOutput() {
        assert.deepEqual(fs.readdirSync(outputRootPath), []);
        assert.equal(state.captures, 0);
    }
    return {start, tick, untilLoaded, begin, complete, main, child, page, client, state, activity, close, outputRootPath, assertCleanup, assertNoOutput};
}

test('an immediate done captures the retained final canvas once, with no archive', async t => {
    const f = fixture(t, post => {
        post(done);
        post({type: 'status', data: 'error', message: 'late'});
    });
    const result = f.start();
    await f.untilLoaded();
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

test("what the artwork reports as an error is shown, and Chrome's request for a site icon is not", async t => {
    const lines = [];
    t.mock.method(console, 'log', line => lines.push(line));
    const f = fixture(t);
    const result = f.start();
    await f.untilLoaded();
    const print = (type, text, url) => f.page.emit('console', {type: () => type, text: () => text, location: () => ({url})});
    print('log', 'Sample 1/2000');
    print('error', 'Failed to load resource: 404', 'https://art.test/favicon.ico');
    print('error', 'Failed to load resource: 404', 'https://art.test/missing.png');
    print('error', 'texture is too large', 'https://art.test/app.js');
    f.main.post(done);
    await f.tick(0);
    await f.tick(100);
    await result;
    assert.deepEqual(
        lines.filter(line => line.includes('reported')).map(line => line.split('reported an error: ')[1]),
        ['Failed to load resource: 404 https://art.test/missing.png', 'texture is too large'],
    );
    assert.ok(!lines.some(line => line.includes('Sample')));
});

test('done waits for CDP completion and archives each file under its output name', async t => {
    const f = fixture(t);
    const result = f.start();
    await f.untilLoaded();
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

test('a download that Chrome is slow to start is still collected', async t => {
    const f = fixture(t);
    const result = f.start();
    await f.untilLoaded();
    f.main.window.owmoRequestedDownloads = 1;
    f.main.post(done);
    await f.tick(100);
    for (let i = 0; i < 50; i++) await f.tick(100);
    assert.equal(f.state.captures, 0);
    f.begin();
    f.complete();
    const {archive} = await tickUntil(f, result);
    assert.equal(path.basename(archive), 'seed.002.zip');
    f.assertCleanup();
});

test('a frame fails when Chrome starts fewer downloads than the artwork asked for', async t => {
    const f = fixture(t);
    const result = f.start({timeout: 60 * 60 * 1000});
    await f.untilLoaded();
    f.main.window.owmoRequestedDownloads = 66;
    f.begin();
    f.complete();
    f.main.post(done);
    await assert.rejects(tickUntil(f, result), /Chrome started only 1 of the artwork's 66 downloads/);
    f.assertNoOutput();
    f.assertCleanup();
});

test('foreign, unrelated and malformed events leave the listener waiting for a valid payload', async t => {
    const f = fixture(t);
    const result = f.start();
    await f.untilLoaded();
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

for (const [name, trigger, expected] of [
    [
        'renderer error with caught run rejection',
        f => f.main.post({type: 'status', data: 'error', message: 'Target closed in artwork'}),
        /Target closed in artwork/,
    ],
    ['renderer cancellation', f => f.main.post({type: 'status', data: 'cancelled'}), /Renderer cancelled/],
    ['page script failure', f => f.page.emit('pageerror', new Error('draw failed')), /Artwork page error: draw failed/],
    ['page crash', f => f.page.emit('error', new Error('boom')), /Page crashed/],
    ['unexpected target close', f => f.page.emit('close'), /Target closed/],
    ['render deadline', f => f.tick(10000), /render-complete wait exceeded render timeout/],
]) {
    test(name + ' skips capture and publication', async t => {
        const f = fixture(t);
        const rejection = assert.rejects(f.start(), error => !(error instanceof CancelledFailure) && expected.test(error.message));
        await f.untilLoaded();
        f.begin();
        f.complete();
        await trigger(f);
        f.main.post(done);
        await rejection;
        f.assertNoOutput();
        f.assertCleanup();
    });
}

test('Temporal cancellation wins over a late done', async t => {
    const f = fixture(t);
    const cancelled = new CancelledFailure('activity cancelled');
    const rejection = assert.rejects(f.start(), error => error === cancelled);
    await f.untilLoaded();
    f.begin();
    f.activity.abort(cancelled);
    f.complete();
    f.main.post(done);
    await rejection;
    f.assertNoOutput();
    f.assertCleanup();
});

test('a finished frame is published when Chrome will not close', async t => {
    const f = fixture(t);
    f.close.mock.mockImplementation(async () => {
        f.state.closes++;
        throw new Error('Process group 1 is still running after a force-stop');
    });
    const result = f.start();
    await f.untilLoaded();
    f.main.post(done);
    await flush();
    await f.tick(100);
    const {screenshot} = await result;
    assert.deepEqual(fs.readFileSync(screenshot), finalCanvas);
    f.assertCleanup();
});

test('a finished frame waits for its folder without rendering again, whatever the render limit', async t => {
    const f = fixture(t);
    const result = f.start({timeout: 10_000});
    await f.untilLoaded();
    fs.renameSync(f.outputRootPath, `${f.outputRootPath}-away`);
    f.main.post(done);
    await flush();
    await f.tick(100);
    await waitUntil(() => describeRunningTasks()[0].includes('waiting for'));
    assert.equal(f.state.closes, 1, 'Chrome has closed by now');
    for (let i = 0; i < 20; i++) await f.tick(2000);
    assert.deepEqual(f.state.heartbeats.at(-1), {waitingFor: f.outputRootPath});
    assert.equal(fs.existsSync(f.outputRootPath), false, 'the missing folder is not created');
    fs.renameSync(`${f.outputRootPath}-away`, f.outputRootPath);
    const {screenshot} = await tickUntil(f, result);
    assert.deepEqual(fs.readFileSync(screenshot), finalCanvas);
    assert.equal(f.state.captures, 1);
    f.assertCleanup();
});

test('a cancel while a finished frame waits for its folder removes the local files', async t => {
    const f = fixture(t);
    const cancelled = new CancelledFailure('activity cancelled');
    const rejection = assert.rejects(f.start(), error => error === cancelled);
    await f.untilLoaded();
    fs.renameSync(f.outputRootPath, `${f.outputRootPath}-away`);
    f.main.post(done);
    await flush();
    await f.tick(100);
    await waitUntil(() => describeRunningTasks()[0].includes('waiting for'));
    f.activity.abort(cancelled);
    await rejection;
    fs.renameSync(`${f.outputRootPath}-away`, f.outputRootPath);
    assert.deepEqual(fs.readdirSync(f.outputRootPath), []);
    f.assertCleanup();
});

test('trouble closing Chrome keeps the original renderer error', async t => {
    const f = fixture(t, post => post({type: 'status', data: 'error', message: 'export failed'}));
    f.close.mock.mockImplementation(async () => {
        f.state.closes++;
        throw new Error('Target closed');
    });
    await assert.rejects(f.start(), /export failed/);
    f.assertNoOutput();
    f.assertCleanup();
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
        await f.untilLoaded();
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
    await f.untilLoaded();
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
    await f.untilLoaded();
    f.begin();
    f.main.post(done);
    await flush();
    await f.tick(100);
    await f.tick(1000);
    await f.tick(8900);
    await rejection;
    f.assertNoOutput();
    f.assertCleanup();
});

const HOUR = 60 * 60 * 1000;
const ANSWER_LIMIT = 2 * 60 * 1000;

// Leaves the page loading, and returns a function that sends the first part of an answer.
function holdLoading(f) {
    const load = f.page.goto;
    const mainFrame = {};
    f.page.mainFrame = () => mainFrame;
    f.page.goto = async url => {
        await load(url);
        return new Promise(() => {});
    };
    return ({isNavigation = true, frame = mainFrame} = {}) =>
        f.page.emit('response', {request: () => ({isNavigationRequest: () => isNavigation}), frame: () => frame});
}

test('a page that never answers fails its frame after 2 minutes', async t => {
    const f = fixture(t);
    const answer = holdLoading(f);
    let settled = false;
    const rejection = assert.rejects(f.start({timeout: HOUR}), /The page didn't answer within 2 minutes/).then(() => {
        settled = true;
    });
    await f.untilLoaded();
    answer({frame: {}});
    answer({isNavigation: false});
    await f.tick(ANSWER_LIMIT - 1);
    assert.equal(settled, false);
    await f.tick(1);
    await rejection;
    f.assertCleanup();
    f.assertNoOutput();
});

test('a page that has answered can take until the render limit to load', async t => {
    const f = fixture(t);
    const answer = holdLoading(f);
    const rejection = assert.rejects(f.start({timeout: HOUR}), /goto exceeded render timeout/);
    await f.untilLoaded();
    await f.tick(ANSWER_LIMIT - 1);
    answer();
    await f.tick(HOUR - ANSWER_LIMIT);
    assert.equal(f.state.closes, 0);
    await f.tick(1);
    await rejection;
    f.assertCleanup();
});

for (const [name, timeout, limit] of [
    ["the job's", 8 * HOUR, 8 * HOUR],
    ['the longest', 48 * HOUR, MAX_RENDER_DURATION_MS],
]) {
    test(`a frame stops at ${name} render limit`, async t => {
        const f = fixture(t);
        const result = f.start({timeout});
        let settled = false;
        const rejection = assert.rejects(result, new RegExp(`exceeded render timeout of ${limit}ms`)).then(() => {
            settled = true;
        });
        await f.untilLoaded();
        await f.tick(limit - 1);
        assert.equal(settled, false);
        await f.tick(1);
        await rejection;
        f.assertNoOutput();
    });
}
