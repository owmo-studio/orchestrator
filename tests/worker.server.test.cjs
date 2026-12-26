// Stops the real worker in the ways a person can, and starts it on machines that aren't ready.
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const dns = require('node:dns/promises');
const fs = require('node:fs');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {POOL_SIZE} = require('../src/constants');
const {Orchestrator} = require('../src/jobs/orchestrator');
const {defineJob} = require('./helpers/jobs.cjs');
const {startServer} = require('./helpers/server.cjs');
const {isRunning, until} = require('./helpers/until.cjs');
const {START_TIMEOUT_MS, workerLab} = require('./helpers/worker.cjs');

const NOT_CONNECTED = '/Volumes/owmo-no-such-drive is not connected to this machine. Connect it, then retry';

let server;
before(async () => {
    server = await startServer();
});
after(() => server?.teardown());

function runCommand(...args) {
    return spawnSync(process.execPath, ['--require', 'ts-node/register', ...args], {
        cwd: path.join(__dirname, '..'),
        env: {...process.env, NODE_ENV: 'production', TEMPORAL_ADDRESS: server.address},
        encoding: 'utf8',
        timeout: START_TIMEOUT_MS,
    });
}

test('Ctrl+C once finishes the current work, then the worker exits promptly', async t => {
    const f = workerLab(t, server);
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
    const f = workerLab(t, server);
    const first = await f.startWorker();
    const job = await f.submit();
    await until(() => f.read('started').length === 1, START_TIMEOUT_MS);
    const second = await f.startWorker();
    await until(() => second.output().includes('Ready for work.'), START_TIMEOUT_MS);
    const stoppedAt = Date.now();
    first.worker.kill('SIGTERM');
    assert.equal((await first.exited).code, 0, first.output());
    assert.equal(isRunning(Number(f.read('started')[0])), false);
    await until(() => f.read('started').length === 2);
    assert.ok(Date.now() - stoppedAt < 10_000);
    f.finish();
    await until(async () => (await job.view()).active[0]?.kind === 'execute');
    await job.cancel();
    assert.equal(f.read('finished').length, 1);
    second.worker.kill('SIGTERM');
    await second.exited;
});

test('after a flush, the only worker takes an urgent job first when it is stopped and started again', async t => {
    const f = workerLab(t, server);
    const started = name => fs.existsSync(path.join(f.root, name, 'started'));
    const names = Array.from({length: POOL_SIZE + 2}, (_, i) => `other${i}`);
    const jobs = [];
    for (const name of names) jobs.push(await f.submit({name}));
    const first = await f.startWorker();
    await until(() => names.filter(started).length === 4, START_TIMEOUT_MS);
    await until(async () => (await Promise.all(jobs.map(job => job.view()))).filter(({active}) => active[0]?.id === 'pre-1').length === POOL_SIZE);
    // Earlier tests cancelled their jobs without a worker to end them, and a flush would count what those still hold.
    await until(async () => (await f.orchestrator.listJobs()).length === names.length);

    jobs.push(await f.submit({name: 'urgent', priority: 'urgent'}));
    const flush = runCommand('src/clients/jobs.cli.ts', 'flush');
    assert.equal(flush.status, 0, flush.stderr);
    assert.match(flush.stdout, /^Flushed 6 waiting tasks\. Next in line:\n\nJOB +NAME +PRIORITY +TASKS\n\S+ +urgent +urgent +1\n/);
    assert.equal(names.filter(started).length, 4);

    first.worker.kill('SIGTERM');
    assert.equal((await first.exited).code, 0, first.output());
    assert.equal(started('urgent'), false);
    for (const name of names) fs.rmSync(path.join(f.root, name, 'started'), {force: true});
    const second = await f.startWorker();
    await until(() => names.filter(started).length + Number(started('urgent')) === 4, START_TIMEOUT_MS);
    assert.ok(started('urgent'), second.output());
    await Promise.all(jobs.map(job => job.cancel()));
    second.worker.kill('SIGTERM');
    await second.exited;
});

test('a cancelled job stops its script within seconds', async t => {
    const f = workerLab(t, server);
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
    const f = workerLab(t, server);
    const {client} = server;
    const handle = await client.workflow.start('job', {
        workflowId: 'old-job',
        taskQueue: 'nobody',
        args: [{}],
        memo: {version: '0.0.1', summary: {id: 'old-job', name: 'left behind'}},
    });
    t.after(() => handle.terminate().catch(() => {}));
    // The list of jobs can be a moment behind.
    await until(async () => (await client.workflow.count(`WorkflowId = 'old-job'`)).count === 1);
    const {exited, output} = await f.startWorker();
    assert.equal((await exited).code, 1);
    assert.match(output(), /these jobs from another version are still open\.[^]*\n {4}left behind \(old-job\), from 0\.0\.1/);
});

test('a job whose drive is missing fails at once and says so, and a job on this machine still runs', async t => {
    const f = workerLab(t, server);
    const {output} = await f.startWorker();
    const away = await f.submitUnchecked({name: 'away', outputPath: '/Volumes/owmo-no-such-drive/away', priority: 'urgent'});
    const here = await f.submit({name: 'here'});
    await until(() => f.read('here/started').length === 1, START_TIMEOUT_MS);
    await until(async () => (await away.view()).failingTasks === 1);
    const {status, failing} = await away.view();
    assert.deepEqual([status, failing[0].id, failing[0].error], ['needs-attention', 'setup', NOT_CONNECTED]);
    assert.match(output(), /\d\d {3}DRIVE MISSING {2}away: folder away, after \ds\n {10}\/Volumes\/owmo-no-such-drive is not connected/);
    assert.equal(fs.existsSync('/Volumes/owmo-no-such-drive'), false);

    const listed = runCommand('src/clients/jobs.cli.ts', 'view', away.id);
    assert.match(listed.stdout, /Failing: [^]*\nsetup +setup +failing +1 +in \d+s +\S.* \/Volumes\/owmo-no-such-drive is not connected/, listed.stderr);
    const retried = runCommand('src/clients/jobs.cli.ts', 'retry');
    assert.match(retried.stdout, /^Trying again now:\n\nJOB +NAME +PRIORITY +TASKS\nunchecke +away +urgent +1$/m, retried.stderr);
    await until(() => output().match(/DRIVE MISSING/g).length === 2);
    await until(async () => (await away.view()).failingTasks === 1);
    // The question lists everything that needs the folder, and shows even though it gets no answer here.
    assert.match(
        runCommand('src/clients/jobs.cli.ts', 'skip', away.id).stderr,
        /This skips 4 tasks:\n\nsetup +setup\ns1-f1 +execute\ns1-f2 +execute\ns1-f3 +execute\n/,
    );
    const skipped = runCommand('src/clients/jobs.cli.ts', 'skip', away.id, '--yes');
    assert.equal(skipped.stdout, 'Skipped setup\n', skipped.stderr);
    await until(async () => (await away.view()).status === 'done');
    await here.cancel();
});

test('a job runs the scripts it was submitted with, whatever happens to their files', async t => {
    const f = workerLab(t, server);
    const job = await f.submit({name: 'packed'});
    fs.rmSync(f.scriptPath);
    await f.startWorker();
    await until(() => f.read('packed/started').length === 1, START_TIMEOUT_MS);
    const saved = JSON.parse(fs.readFileSync(path.join(f.root, 'packed/job.json'), 'utf8'));
    assert.deepEqual(saved.scripts.work, {pre: [{path: 'script.sh'}]});
    assert.match(saved.scripts.files['script.sh'], /echo \$\$ >> started/);
    await job.cancel();
});

test('a worker that finds several problems lists them all and takes no work', async t => {
    const f = workerLab(t, server);
    const job = await f.submit();
    const {exited, output} = await f.startWorker({SCRIPT_TOOLS: 'bash,owmo-no-such-tool,owmo-other-tool'});
    assert.equal((await exited).code, 1);
    assert.match(output(), /This machine isn't ready/);
    assert.match(output(), / - owmo-no-such-tool isn't installed[^]* - owmo-other-tool isn't installed/);
    assert.deepEqual(f.read('started'), []);
    await job.cancel();
});

test('a worker that cannot reach the server says so along with its other problems', async t => {
    const f = workerLab(t, server);
    const {exited, output} = await f.startWorker({TEMPORAL_ADDRESS: '127.0.0.1:1', SCRIPT_TOOLS: 'owmo-no-such-tool'});
    assert.equal((await exited).code, 1);
    assert.match(output(), / - owmo-no-such-tool isn't installed/);
    assert.match(output(), / - The Temporal server at 127\.0\.0\.1:1 can't be reached/);

    const unset = await f.startWorker({TEMPORAL_ADDRESS: '', SCRIPT_TOOLS: 'owmo-no-such-tool'});
    assert.equal((await unset.exited).code, 1);
    assert.match(unset.output(), /isn't ready[^]* - owmo-no-such-tool isn't installed[^]* - Set TEMPORAL_ADDRESS in \.env/);
});

test('a worker refuses to start next to one of another version, and names the version', async t => {
    const f = workerLab(t, server);
    const {client} = server;
    const worker = {id: 'worker/newer', machine: 'render-2', pid: 1, profile: 'default', limits: {}, version: '99.0.0', startedAt: new Date().toISOString()};
    const handle = await client.workflow.start('workerPresence', {
        workflowId: worker.id,
        taskQueue: 'nobody',
        args: [worker.id],
        memo: {version: worker.version, worker},
    });
    t.after(() => handle.terminate().catch(() => {}));
    await until(async () => (await f.orchestrator.listWorkers()).length === 1);
    const {exited, output} = await f.startWorker();
    assert.equal((await exited).code, 1);
    assert.match(output(), /the workers on render-2 use 99\.0\.0\. Use 99\.0\.0 here/);
    assert.doesNotMatch(output(), /still open/, 'the other worker itself is not a job');
});

test('workers are listed with their work, and leave the list when they stop or crash', async t => {
    const f = workerLab(t, server);
    const {worker, exited} = await f.startWorker();
    const job = await f.submit();
    const find = async pid => (await f.orchestrator.listWorkers()).find(entry => entry.pid === pid);
    await until(async () => (await find(worker.pid))?.running.length === 1, START_TIMEOUT_MS);
    const listed = await find(worker.pid);
    assert.equal(listed.state, 'ready');
    assert.equal(listed.profile, 'Scripts');
    assert.equal(listed.limits.script, 4);
    assert.ok(Date.now() - Date.parse(listed.lastSeenAt) < 10_000);
    assert.deepEqual(listed.running, [{jobId: job.id, taskId: 'pre-1', label: 'script script.sh', waitingFor: null}]);

    worker.kill('SIGINT');
    await until(async () => (await find(worker.pid))?.state === 'stopping', 15_000);
    f.finish();
    assert.equal((await exited).code, 0);
    await until(async () => !(await find(worker.pid)));

    const crashing = await f.startWorker();
    await until(async () => find(crashing.worker.pid), START_TIMEOUT_MS);
    crashing.worker.kill('SIGKILL');
    await crashing.exited;
    assert.ok(await find(crashing.worker.pid), 'nobody has noticed yet');
    const next = await f.startWorker();
    await until(async () => find(next.worker.pid), START_TIMEOUT_MS);
    await until(async () => !(await find(crashing.worker.pid)));
    await job.cancel();
    next.worker.kill('SIGTERM');
    await next.exited;
});

test('a worker says whether it is for production or a test, and hides what Temporal logs as it starts and stops', async t => {
    const f = workerLab(t, server);
    const {worker, exited, output} = await f.startWorker();
    await until(() => output().includes('Ready for work.'), START_TIMEOUT_MS);
    worker.kill('SIGINT');
    assert.equal((await exited).code, 0, output());
    assert.match(output(), /^Production worker: Scripts\n {2}Server {3}\S+:\d+\n {2}Runs {5}4 scripts at a time\n {2}Version {2}\d/);
    assert.doesNotMatch(output(), /Worker state changed|webpack|not polling/);
});

test('connecting to a server by name asks DNS only for its address, so a command can close at once', async t => {
    const resolveTxt = t.mock.method(dns, 'resolveTxt', async () => []);
    const orchestrator = await Orchestrator.connect(server.address.replace('127.0.0.1', 'localhost'));
    t.after(() => orchestrator.close());
    await orchestrator.listJobs();
    assert.equal(resolveTxt.mock.callCount(), 0);
});

test('submit shows the whole job with its environment, and needs only a server', async t => {
    const f = workerLab(t, server);
    const file = path.join(f.root, 'blue.json');
    fs.writeFileSync(file, JSON.stringify({format: 2, ...defineJob({name: 'blue', outputPath: path.join(f.root, 'blue')})}));
    const submit = runCommand('src/clients/submit.cli.ts', '--file', file, '--yes');
    assert.equal(submit.status, 0, submit.stderr);
    const id = /Submitted "blue" to production - (\S+)/.exec(submit.stdout)?.[1];
    t.after(() => f.orchestrator.cancel(id));
    assert.ok(submit.stdout.includes(`  Environment  Production, ${server.address}\n  Name         blue\n`), submit.stdout);
});
