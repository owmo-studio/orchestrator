// Runs the real worker with an output drive that stops answering. It has its own file because it takes a while.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {makeDrive} = require('./helpers/fakeDrive.cjs');
const {startServer} = require('./helpers/server.cjs');
const {until} = require('./helpers/until.cjs');
const {START_TIMEOUT_MS, workerLab} = require('./helpers/worker.cjs');

let server;
before(async () => {
    server = await startServer();
});
after(() => server?.teardown());

test('a drive that hangs neither freezes a worker nor keeps it from stopping', async t => {
    const f = workerLab(t, server);
    const drive = makeDrive(t);
    const env = {...drive.env, OUTPUT_ROOT_PATH: drive.path};
    const options = ['--require', path.join(__dirname, 'helpers/fakeDrive.cjs')];
    const {worker, exited, output} = await f.startWorker(env, options);
    const find = async () => (await f.orchestrator.listWorkers()).find(entry => entry.pid === worker.pid);
    await until(async () => (await find())?.state === 'ready', START_TIMEOUT_MS);
    drive.set('hung');
    await until(async () => (await find()).state === 'waiting-for-drive', 30_000);
    await until(async () => Date.now() - Date.parse((await find()).lastSeenAt) < 6000);
    drive.release('on');
    await until(async () => (await find()).state === 'ready', 30_000);
    // Long enough for the regular check to get stuck.
    drive.set('hung');
    await new Promise(resolve => setTimeout(resolve, 3000));
    const stoppedAt = Date.now();
    worker.kill('SIGINT');
    assert.equal((await exited).signal, 'SIGKILL', output());
    assert.ok(Date.now() - stoppedAt < 8000, `took ${Date.now() - stoppedAt} ms`);
    assert.equal(await find(), undefined);

    // Startup doesn't wait for it either, though an earlier worker left a copy on it.
    const run = path.join(f.root, 'owmo-orchestrator', 'worker-1-crashed');
    fs.mkdirSync(path.join(run, 'partial'), {recursive: true});
    fs.writeFileSync(path.join(run, 'worker.json'), JSON.stringify({pid: 1, startedAt: 'earlier'}));
    fs.writeFileSync(path.join(run, 'partial', '.capture-x'), path.join(drive.path, '.capture-x'));
    const startedAt = Date.now();
    const next = await f.startWorker(env, options);
    await next.exited;
    assert.match(next.output(), / - The output drive \/Volumes\/owmo-fake-drive is not connected/);
    assert.ok(Date.now() - startedAt < 40_000);
    assert.ok(fs.existsSync(path.join(run, 'partial', '.capture-x')), 'its record is kept for later');
});
