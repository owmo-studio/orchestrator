// Real captures in a real Chrome. They check how Chrome is started and stopped, not what artwork looks like.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {CancelledFailure} = require('@temporalio/activity');
const {MockActivityEnvironment} = require('@temporalio/testing');
const JSZip = require('jszip');
const {snapshotCanvasArchiveDownloads} = require('../src/activities/snapshotCanvasArchiveDownloads');
const {Chrome} = require('../src/capture/chrome');
const {assertCompletePng} = require('../src/common/png');
const {listProcesses} = require('../src/common/processGroup');
const {findChromeGroups, WorkerRun} = require('../src/workers/workerRun');
const {ORIGIN} = require('./helpers/jobs.cjs');
const {until} = require('./helpers/until.cjs');

const artwork = `<!doctype html><canvas></canvas><script>
const params = new URLSearchParams(location.search);
const config = JSON.parse(params.get('config'));
const canvas = document.querySelector('canvas');
canvas.width = Number(params.get('size')) || config.width;
canvas.height = Number(params.get('size')) || config.height;
canvas.getContext('2d').fillRect(0, 0, 10, 10);
fetch('/started');
// Every way that artwork starts a download, without a pause between them.
for (let i = 0; i < Number(params.get('downloads')); i++) {
    const link = document.createElement('a');
    link.download = i + '.txt';
    if (i % 3 === 0) {
        link.href = 'data:text/plain,view ' + i;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    } else {
        link.href = URL.createObjectURL(new Blob(['view ' + i]));
        if (i % 3 === 1) link.click();
        else link.dispatchEvent(new MouseEvent('click'));
        URL.revokeObjectURL(link.href);
    }
}
if (params.has('downloads')) {
    const link = document.createElement('a');
    link.href = 'data:text/plain,prevented';
    link.download = 'prevented.txt';
    link.addEventListener('click', event => event.preventDefault());
    link.click();
}
const status = params.get('status');
if (status !== 'none') postMessage({type: 'status', data: status, message: 'artwork failed'}, '*');
</script>`;

let server;
let onStarted = () => {};
before(async () => {
    server = http.createServer((request, response) => {
        if (request.url === '/started') onStarted();
        response.statusCode = Number(new URL(request.url, 'http://artwork').searchParams.get('http') ?? 200);
        response.setHeader('content-type', 'text/html');
        response.end(artwork);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
});
after(() => server.close());

const findChrome = async () => findChromeGroups(await listProcesses(), WorkerRun.current.path);

function fixture(t) {
    const outputRootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-chrome-test-'));
    t.after(() => fs.rmSync(outputRootPath, {recursive: true, force: true}));
    const env = new MockActivityEnvironment();
    const started = new Promise(resolve => {
        onStarted = resolve;
    });
    const start = (status, {query = '', ...overrides} = {}) =>
        env.run(
            snapshotCanvasArchiveDownloads,
            {
                url: `http://127.0.0.1:${server.address().port}/?status=${status}${query}`,
                seed: 'seed',
                uuid: 'test',
                tag: 'general',
                width: 64,
                height: 48,
                devicePixelRatio: 1,
                frame: {index: 0, fps: 1, padding: 0, isPadded: false},
                timeout: 60000,
                outputRootPath,
                ...overrides,
            },
            ORIGIN,
        );
    async function assertNothingLeft(files) {
        assert.deepEqual(fs.readdirSync(outputRootPath), files);
        assert.deepEqual(await findChrome(), []);
        assert.deepEqual(
            fs.readdirSync(WorkerRun.current.path).filter(name => name.startsWith('chrome-') || name.startsWith('capture-')),
            [],
        );
    }
    return {assertNothingLeft, env, outputRootPath, start, started};
}

test('a capture publishes a complete PNG and closes its Chrome', async t => {
    const f = fixture(t);
    const {screenshot} = await f.start('done');
    assertCompletePng(fs.readFileSync(screenshot), 64, 48);
    await f.assertNothingLeft(['seed.png']);
});

test('every file that artwork downloads is collected, however many it starts at once', async t => {
    const f = fixture(t);
    const {archive} = await f.start('done', {query: '&downloads=99'});
    const {files} = await JSZip.loadAsync(fs.readFileSync(archive));
    const expected = Array.from({length: 99}, (_, i) => [`seed.${i}.txt`, `view ${i}`]);
    const collected = await Promise.all(Object.values(files).map(async file => [file.name, await file.async('string')]));
    assert.deepEqual(collected.sort(), expected.sort());
    await f.assertNothingLeft(['seed.png', 'seed.zip']);
});

test('a canvas too large for Chrome fails instead of publishing an empty PNG', async t => {
    const f = fixture(t);
    await assert.rejects(f.start('done', {query: '&size=16385'}), /no image for the 16385 × 16385 px canvas/);
    await f.assertNothingLeft([]);
});

test('an artwork error closes Chrome', async t => {
    const f = fixture(t);
    await assert.rejects(f.start('error'), /artwork failed/);
    await f.assertNothingLeft([]);
});

test('a page that answers with an error fails at once, whatever is on it', async t => {
    const f = fixture(t);
    const startedAt = Date.now();
    for (const [code, name] of [
        [404, 'Not Found'],
        [503, 'Service Unavailable'],
    ]) {
        await assert.rejects(f.start('none', {query: `&http=${code}`}), {message: `The page answered with HTTP ${code} ${name}`});
    }
    assert.ok(Date.now() - startedAt < 30_000, 'long before the time limit of a minute');
    await f.assertNothingLeft([]);
});

test('a render that runs out of time closes Chrome', async t => {
    const f = fixture(t);
    await assert.rejects(f.start('none', {timeout: 3000}), /exceeded render timeout of 3000ms/);
    await f.assertNothingLeft([]);
});

test('a cancelled render closes Chrome', async t => {
    const f = fixture(t);
    const rejection = assert.rejects(f.start('none'), CancelledFailure);
    await f.started;
    f.env.cancel();
    await rejection;
    await f.assertNothingLeft([]);
});

test('a capture cancelled while Chrome is opening leaves nothing behind', async t => {
    const f = fixture(t);
    const rejection = assert.rejects(f.start('none'), CancelledFailure);
    await until(async () => (await findChrome()).length > 0);
    f.env.cancel();
    await rejection;
    await f.assertNothingLeft([]);
});

test('killing Chrome fails that run only, and the next one renders', async t => {
    const f = fixture(t);
    const rejection = assert.rejects(f.start('none'), /Chrome closed during render|Target closed/);
    await f.started;
    const [group] = await findChrome();
    process.kill(group, 'SIGKILL');
    await rejection;
    await f.assertNothingLeft([]);
    await f.start('done');
    await f.assertNothingLeft(['seed.png']);
});

test('a Chrome that will not close is force-stopped, and its frame is still published', async t => {
    const f = fixture(t);
    const close = Chrome.prototype.close;
    let outcome;
    t.mock.method(Chrome.prototype, 'close', async function () {
        const [group] = await findChrome();
        process.kill(-group, 'SIGSTOP');
        const started = Date.now();
        outcome = await close.call(this);
        assert.ok(Date.now() - started >= 4900, 'it gets 5 seconds to close');
        return outcome;
    });
    const {screenshot} = await f.start('done');
    assert.equal(outcome, 'force-stopped');
    assertCompletePng(fs.readFileSync(screenshot), 64, 48);
    await f.assertNothingLeft(['seed.png']);
});

test('closing Chrome leaves no timer that would keep a stopping worker open', async () => {
    const countTimers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
    const chrome = new Chrome();
    await chrome.launch();
    const before = countTimers();
    assert.equal(await chrome.close(), 'closed');
    assert.ok(countTimers() <= before);
});

test('a stop during startup closes every Chrome that is open or opening', async t => {
    const f = fixture(t);
    const [open, opening] = [new Chrome(), new Chrome()];
    await open.launch();
    void opening.launch();
    await Chrome.closeAll();
    await f.assertNothingLeft([]);
});
