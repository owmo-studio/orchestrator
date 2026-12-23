// Starts the real worker command against a temporary Temporal server, and stops it in the ways a person can.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {Orchestrator} = require('../src/jobs/orchestrator');
const {defineJob} = require('./helpers/jobs.cjs');
const {startServer} = require('./helpers/server.cjs');
const {isRunning, until} = require('./helpers/until.cjs');

const START_TIMEOUT_MS = 60_000;
let server;
before(async () => {
    server = await startServer();
});
after(() => server?.teardown());

function fixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-worker-server-test-')));
    const workers = [];
    t.after(() => {
        for (const worker of workers) if (worker.exitCode === null) worker.kill('SIGKILL');
        fs.rmSync(root, {recursive: true, force: true});
    });
    const scriptPath = path.join(root, 'script.sh');
    fs.writeFileSync(scriptPath, `cd "$1"\necho $$ >> started\nuntil [ -f finish ]; do sleep 0.1; done\necho done >> finished\n`);
    const read = name => (fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8').trim().split('\n') : []);

    async function startWorker() {
        const worker = spawn(process.execPath, ['--require', 'ts-node/register', 'src/workers/worker.ts', '--profile', 'Scripts'], {
            cwd: path.join(__dirname, '..'),
            env: {...process.env, NODE_ENV: 'production', TEMPORAL_ADDRESS: server.address, TMPDIR: root},
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        workers.push(worker);
        let output = '';
        for (const stream of [worker.stdout, worker.stderr]) stream.setEncoding('utf8').on('data', data => (output += data));
        const exited = new Promise(resolve => worker.once('exit', (code, signal) => resolve({code, signal, at: Date.now()})));
        return {worker, exited, output: () => output};
    }
    const orchestrator = new Orchestrator(server.client);
    // One frame that never runs, because this worker takes only scripts.
    async function submit() {
        const id = await orchestrator.submit(defineJob({outputPath: root, scripts: {work: {pre: [{path: scriptPath}]}}}));
        return {cancel: () => orchestrator.cancel(id), view: () => orchestrator.getJob(id)};
    }
    return {root, read, startWorker, submit, finish: () => fs.writeFileSync(path.join(root, 'finish'), '')};
}

test('Ctrl+C once finishes the current work, then the worker exits promptly', async t => {
    const f = fixture(t);
    const {worker, exited, output} = await f.startWorker();
    const job = await f.submit();
    await until(() => f.read('started').length === 1, START_TIMEOUT_MS);
    worker.kill('SIGINT');
    await until(() => output().includes('Finishing before stopping: script script.sh'));
    // Without the long grace time, Temporal would cancel the script here.
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(worker.exitCode, null);
    const finishedAt = Date.now();
    f.finish();
    const {code, at} = await exited;
    assert.equal(code, 0, output());
    assert.ok(at - finishedAt < 4000, `took ${at - finishedAt} ms to exit`);
    assert.deepEqual([f.read('started').length, f.read('finished').length], [1, 1]);
    await job.cancel();
});

test('a stop command hands the work back, and another worker takes it straight away', async t => {
    const f = fixture(t);
    const first = await f.startWorker();
    const job = await f.submit();
    await until(() => f.read('started').length === 1, START_TIMEOUT_MS);
    const second = await f.startWorker();
    await until(() => /RUNNING/.test(second.output()), START_TIMEOUT_MS);
    const stoppedAt = Date.now();
    first.worker.kill('SIGTERM');
    assert.equal((await first.exited).code, 0, first.output());
    assert.equal(isRunning(Number(f.read('started')[0])), false);
    await until(() => f.read('started').length === 2);
    assert.ok(Date.now() - stoppedAt < 10_000);
    f.finish();
    await until(async () => (await job.view()).active[0]?.kind === 'capture');
    await job.cancel();
    assert.equal(f.read('finished').length, 1);
    second.worker.kill('SIGTERM');
    await second.exited;
});

test('a cancelled job stops its script within seconds', async t => {
    const f = fixture(t);
    const {worker, exited} = await f.startWorker();
    const job = await f.submit();
    await until(() => f.read('started').length === 1, START_TIMEOUT_MS);
    // The first heartbeat is never held back, so cancel after it.
    await new Promise(resolve => setTimeout(resolve, 3000));
    const cancelledAt = Date.now();
    await job.cancel();
    await until(() => !isRunning(Number(f.read('started')[0])), 15_000);
    // Temporal's own heartbeat settings would make this take minutes.
    assert.ok(Date.now() - cancelledAt < 10_000);
    worker.kill('SIGTERM');
    await exited;
});

test('a worker refuses to start while a job from another version is open, and names it', async t => {
    const f = fixture(t);
    const {client} = server;
    const handle = await client.workflow.start('job', {
        workflowId: 'old-job',
        taskQueue: 'nobody',
        args: [{}],
        memo: {version: '0.0.1', summary: {name: 'left behind'}},
    });
    t.after(() => handle.terminate().catch(() => {}));
    // The list of jobs can be a moment behind.
    await until(async () => (await client.workflow.count(`WorkflowId = 'old-job'`)).count === 1);
    const {exited, output} = await f.startWorker();
    assert.equal((await exited).code, 1);
    assert.match(output(), /these jobs from another version are still open:\n {2}left behind \(old-job\), from 0\.0\.1/);
});
