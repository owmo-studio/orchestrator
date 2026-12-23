const assert = require('node:assert/strict');
const {test} = require('node:test');
const {ApplicationFailure, CancelledFailure} = require('@temporalio/common');
const {MockActivityEnvironment} = require('@temporalio/testing');
const {DriveUnavailable} = require('../src/common/drives');
const {setTerminalTitle} = require('../src/common/logging');
const {formatDuration} = require('../src/common/text');
const {runTask} = require('../src/workers/runningTasks');
const {TaskLog} = require('../src/workers/taskLog');
const {ORIGIN} = require('./helpers/jobs.cjs');

function fixture(t, origin = ORIGIN) {
    t.mock.timers.enable({apis: ['setInterval', 'Date']});
    const lines = [];
    t.mock.method(console, 'log', line => lines.push(line.replace(/^\d\d:\d\d:\d\d {2}/, '')));
    const log = new TaskLog('capture a frame 57', origin);
    t.after(() => log.close());
    return {lines, log};
}

test('each event is one line, with the job, the task and how long it took', t => {
    const {lines, log} = fixture(t);
    log.started();
    t.mock.timers.tick(92_000);
    log.finished();
    assert.deepEqual(lines, ['test: capture a frame 57 started', 'test: capture a frame 57 done in 1m 32s']);
});

test('a task that runs again says which run it is', t => {
    const {lines, log} = fixture(t, {jobName: 'blue', run: 2});
    log.started();
    assert.deepEqual(lines, ['blue: capture a frame 57 started, run 2']);
});

test('trouble stands out with a word and a colour, and says when it tries again and what to do', t => {
    const {lines, log} = fixture(t, {jobName: 'blue', run: 3});
    t.mock.timers.tick(8000);
    const color = process.env.FORCE_COLOR;
    t.after(() => (color === undefined ? delete process.env.FORCE_COLOR : (process.env.FORCE_COLOR = color)));
    delete process.env.FORCE_COLOR;
    log.failed(new Error('Artwork page error: x is not defined'), false);
    log.failed(new DriveUnavailable('/Volumes/Renders is not connected to this machine. Connect it, then retry'), false);
    const next = 'Tries again in 4m 0s, or at once with "npm run retry:test".';
    assert.deepEqual(lines, [
        ` FAILED  blue: capture a frame 57, after 8s\n          Artwork page error: x is not defined\n          ${next}`,
        ` DRIVE MISSING  blue: capture a frame 57, after 8s\n          /Volumes/Renders is not connected to this machine. Connect it, then retry\n          ${next}`,
    ]);
    process.env.FORCE_COLOR = '1';
    log.failed(new Error('broken'), false);
    assert.match(lines[2], /\x1b\[31m[^]* FAILED [^]*broken/);
});

test('a finished frame that cannot be saved says so every five minutes and in the title, until it is over', t => {
    const {lines, log} = fixture(t);
    const titles = [];
    const isTTY = process.stdout.isTTY;
    const write = process.stdout.write.bind(process.stdout);
    t.after(() => (process.stdout.isTTY = isTTY));
    process.stdout.isTTY = true;
    t.mock.method(process.stdout, 'write', (text, ...rest) => {
        const [, title] = /^\x1b\]0;(.*)\x07$/.exec(text) ?? [];
        return title === undefined ? write(text, ...rest) : titles.push(title) > 0;
    });
    setTerminalTitle('Production worker: default');
    log.waitingToSave('/Volumes/Renders');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /CAN'T SAVE [^]*frame 57 is rendered, but \/Volumes\/Renders can't be reached\n.*Connect it to save the frame/);
    t.mock.timers.tick(20 * 60 * 1000);
    assert.equal(lines.length, 5);
    assert.equal(new Set(lines).size, 1);
    // A script that ends in the meantime changes nothing.
    new TaskLog('script a.sh', ORIGIN).close();
    assert.deepEqual(titles, ['Production worker: default', "CAN'T SAVE to /Volumes/Renders | Production worker: default"]);

    log.waitingToSave(null);
    assert.equal(titles.pop(), 'Production worker: default');
    t.mock.timers.tick(20 * 60 * 1000);
    assert.deepEqual(lines.slice(5), ['test: capture a frame 57 can be saved now, because its folder is back']);

    // So does the end of the task, such as when its job is cancelled.
    log.waitingToSave('/Volumes/Renders');
    log.close();
    assert.equal(titles.pop(), 'Production worker: default');
    t.mock.timers.tick(20 * 60 * 1000);
    assert.equal(lines.length, 7);
});

test('work that is stopped, cancelled or handed back is not called a failure', t => {
    const {lines, log} = fixture(t);
    log.failed(ApplicationFailure.create({type: 'WorkerStopped', message: 'stopped'}), true);
    log.failed(new CancelledFailure('CANCELLED'), true);
    log.failed(new CancelledFailure('The job ended'), false);
    assert.deepEqual(
        lines.map(line => line.replace('test: capture a frame 57 ', '')),
        ['stopped and handed back', 'cancelled', 'cancelled'],
    );
});

test('a long error shows its first line and its last ones', t => {
    const {lines, log} = fixture(t);
    log.failed(new Error(`Script exited with code 1\n${'banner\n'.repeat(50)}frame=1\rframe=2\r\nno such file\n${'x'.repeat(500)}`), false);
    const shown = lines[0].split('\n');
    assert.equal(shown.length, 7);
    assert.deepEqual(
        shown.slice(1, 5).map(line => line.trim()),
        ['Script exited with code 1', 'frame=1', 'frame=2', 'no such file'],
    );
    assert.equal(shown[5].trim().length, 200);
});

test('output shows once a minute, and only the latest', t => {
    const {lines, log} = fixture(t);
    for (let sample = 1; sample <= 500; sample++) log.progress(`Sample ${sample}/2000\n`);
    assert.deepEqual(lines, []);
    t.mock.timers.tick(60_000);
    assert.deepEqual(lines, ['test: capture a frame 57 after 1m 0s: Sample 500/2000']);
    t.mock.timers.tick(60_000);
    assert.equal(lines.length, 1, 'nothing new to show');
    log.progress('frame= 10\rframe= 20\r');
    t.mock.timers.tick(60_000);
    assert.match(lines[1], /after 3m 0s: frame= 20$/);
    log.progress('more');
    log.close();
    t.mock.timers.tick(60_000);
    assert.equal(lines.length, 2, 'nothing after it ends');
});

test('an artwork that keeps reporting errors shows each once, and three at most', t => {
    const {lines, log} = fixture(t);
    for (const text of ['a', 'a', 'b\nat x.js', 'a', 'c', 'd', 'e']) log.problem(text);
    assert.deepEqual(
        lines.map(line => line.replace('test: capture a frame 57 reported an error: ', '')),
        ['a', 'b', 'c'],
    );
});

test("an error is cut before it's sent to Temporal, with its stack", async t => {
    t.mock.method(console, 'log', () => {});
    const error = new Error(`Shader failed: ${'code '.repeat(200_000)} at line 7`);
    const run = work => new MockActivityEnvironment().run(() => runTask({...ORIGIN, label: 'capture a'}, work));
    const rejected = await run(async () => {
        throw error;
    }).catch(err => err);
    assert.equal(rejected.message.length, 2000);
    assert.match(rejected.message, /^Shader failed: code [^]*…[^]* at line 7$/);
    assert.ok(rejected.stack.length < 5000 && rejected.stack.includes('taskLog.test.cjs'), 'it still says where it happened');
});

test('a small job like creating a folder shows only if it fails', async t => {
    const {lines} = fixture(t);
    const run = work => new MockActivityEnvironment().run(() => runTask({...ORIGIN, label: 'folder a', isMinor: true}, work));
    await run(async () => {});
    assert.deepEqual(lines, []);
    await assert.rejects(
        run(async () => {
            throw new Error('disk is full');
        }),
    );
    assert.equal(lines.length, 1);
    assert.match(lines[0], /FAILED {2}test: folder a, after 0s\n {10}disk is full\n/);
});

test('times are short', () => {
    assert.deepEqual([400, 59_600, 60_000, 3_600_000, 3_725_000].map(formatDuration), ['0s', '1m 0s', '1m 0s', '1h 0m 0s', '1h 2m 5s']);
});
