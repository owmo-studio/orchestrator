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

test('a drive that hangs holds up only the jobs that need it, and never the worker itself', async t => {
    const f = workerLab(t, server);
    const drive = makeDrive(t, 'hung');
    const options = ['--require', path.join(__dirname, 'helpers/fakeDrive.cjs')];
    const {worker, exited, output} = await f.startWorker(drive.env, options);
    const find = async () => (await f.orchestrator.listWorkers()).find(entry => entry.pid === worker.pid);
    // A question about a job fails if no worker answers it in time.
    await until(() => output().includes('Ready for work.'), START_TIMEOUT_MS);
    const away = await f.submitUnchecked({name: 'away', outputPath: `${drive.path}/away`});
    const here = await f.submit({name: 'here'});
    await until(async () => (await away.view()).failing[0]?.error?.includes('is not connected'), START_TIMEOUT_MS);
    assert.match(output(), /DRIVE MISSING {2}away: folder away, after \d+s\n.*\/Volumes\/owmo-fake-drive is not connected to this machine/);
    await until(() => f.read('here/started').length === 1, START_TIMEOUT_MS);
    assert.ok(Date.now() - Date.parse((await find()).lastSeenAt) < 6000);
    fs.writeFileSync(path.join(f.root, 'here/finish'), '');
    await until(() => f.read('here/finished').length === 1);

    // A call on the drive is still open by now.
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
    const next = await f.startWorker(drive.env, options);
    await until(() => next.output().includes('Ready for work.'), 40_000);
    assert.ok(fs.existsSync(path.join(run, 'partial', '.capture-x')), 'its record is kept for later');

    // Once the drive is back, one retry is enough.
    drive.release('on');
    assert.deepEqual(
        (await f.orchestrator.retryAll()).map(({name, tasks}) => [name, tasks]),
        [['away', 1]],
    );
    await until(async () => (await away.view()).failingTasks === 0 && fs.existsSync(path.join(drive.files, 'away/job.json')), 30_000);
    await Promise.all([away.cancel(), here.cancel()]);
});
