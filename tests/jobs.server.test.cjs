const assert = require('node:assert/strict');
const os = require('node:os');
const {after, before, describe, test} = require('node:test');
const {Client, Connection} = require('@temporalio/client');
const {perPool} = require('../src/jobs/allocator');
const {ensureQueue, findJobsFromOtherVersions} = require('../src/jobs/lookup');
const {Orchestrator} = require('../src/jobs/orchestrator');
const {createServer} = require('../src/workers/server');
const {defineJob, frames, OUTPUT_PATH, script} = require('./helpers/jobs.cjs');
const {driveMissing, gate, openLab, startLabServer, waitFor, workerStopped} = require('./helpers/server.cjs');

// Each test gets its own namespace, so they share one server without sharing a queue.
const tests = {};
let server;

// The ten tasks in a pool can start in any order, so jobs can overlap by that much and no more.
function assertHandedOutBefore(seeds, first, second) {
    const overlap = seeds.slice(seeds.indexOf(second)).filter(seed => seed === first).length;
    assert.ok(overlap < 10, `${overlap} of ${first} ran after ${second} started`);
}

// Frames can start once the job's folder is there.
async function folderIsMade(lab, id) {
    await waitFor(async () => (await lab.orchestrator.listTasks(id, {states: ['done']})).tasks.some(task => task.id === 'setup'), `the folder of ${id}`);
}

function serverTest(name, options, body) {
    tests[`t${Object.keys(tests).length}`] = {name, options, body};
}

serverTest('a job runs its folders, scripts and frames in order', {}, async lab => {
    const received = {};
    lab.run = async (id, params) => void (received[id] = params);
    const definition = defineJob({
        sequence: {...frames(3), perSeedDirectory: true},
        frameTimeLimitMinutes: 2,
        scripts: {work: {pre: [script('w1')], post: [script('w2')]}, sequence: {post: [script('encode')]}, frame: {post: [script('f')]}},
    });
    const id = await lab.orchestrator.submit(definition);
    await lab.waitFor(id, job => job.status === 'done');
    assert.deepEqual(lab.fullLog.slice(0, 3), [`folder ${OUTPUT_PATH}`, script('w1').path, `folder ${OUTPUT_PATH}/a`]);
    assert.deepEqual(lab.fullLog.slice(-2), [script('encode').path, script('w2').path]);
    assert.equal(lab.fullLog.length, 11);
    assert.deepEqual(lab.folders, [{path: OUTPUT_PATH, jobFile: {format: 2, ...definition}}, {path: `${OUTPUT_PATH}/a`}]);
    assert.equal(received['a/1'].timeout, 2 * 60 * 1000);
    const job = await lab.orchestrator.getJob(id);
    assert.deepEqual(job.frames, {total: 3, waiting: 0, active: 0, suspended: 0, skipped: 0, done: 3});
    assert.ok(job.finishedAt);
    const {tasks} = await lab.orchestrator.listTasks(id, {states: ['done']});
    assert.equal(tasks.length, 11);
    assert.ok(tasks.every(task => task.machine === 'fake' && task.runs === 1));
    await waitFor(async () => (await lab.orchestrator.listJobs({finished: true}))[0]?.status === 'done', 'the finished job in the list');
    assert.deepEqual(await lab.orchestrator.listJobs(), []);
});

serverTest('a frame that keeps failing is suspended after three runs, and only it runs again', {}, async lab => {
    let isFixed = false;
    lab.run = async id => {
        if (id === 'a/2' && !isFixed) throw new Error('bad artwork');
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(20), scripts: {sequence: {post: [script('encode')]}}}));
    await lab.waitFor(id, job => job.status === 'needs-attention');
    await lab.waitFor(id, job => job.frames.done === 19);
    const {suspended} = await lab.orchestrator.getJob(id);
    assert.deepEqual(
        suspended.map(({id: task, runs, error, state, outputPath}) => ({task, runs, error, state, outputPath})),
        [{task: 's1-f2', runs: 3, error: 'bad artwork', state: 'suspended', outputPath: `${OUTPUT_PATH}/a.0002.png`}],
    );
    assert.equal(lab.log.filter(entry => entry === 'a/2').length, 3);
    assert.ok(!lab.log.includes(script('encode').path), 'the encode waits for the frame');
    await assert.rejects(lab.orchestrator.retry(id, ['s1-f3']), /s1-f3 is done, not suspended/);

    isFixed = true;
    const countBefore = lab.log.length;
    assert.deepEqual(await lab.orchestrator.retry(id), ['s1-f2']);
    await lab.waitFor(id, job => job.status === 'done');
    assert.deepEqual(lab.log.slice(countBefore), ['a/2', script('encode').path]);
    await assert.rejects(lab.orchestrator.retry(id), /already ended \(done\)/);
});

serverTest('a skipped frame lets the waiting work run, and stays listed as skipped', {}, async lab => {
    lab.run = async id => {
        if (id === 'a/2') throw new Error('bad artwork');
    };
    const id = await lab.orchestrator.submit(defineJob({scripts: {sequence: {post: [script('encode')]}}}));
    await lab.waitFor(id, job => job.status === 'needs-attention' && job.frames.done === 2);
    assert.deepEqual(await lab.orchestrator.skip(id, ['s1-f2']), ['s1-f2']);
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(lab.log.at(-1), script('encode').path);
    const job = await lab.orchestrator.getJob(id);
    assert.equal(job.frames.skipped, 1);
    assert.deepEqual(
        job.skipped.map(({id: task, state}) => ({task, state})),
        [{task: 's1-f2', state: 'skipped'}],
    );
});

serverTest('a skipped frame cannot be retried while its job is still open', {}, async lab => {
    lab.run = async id => {
        if (id === 'a/1' || id === 'a/2') throw new Error('bad artwork');
    };
    const id = await lab.orchestrator.submit(defineJob());
    await lab.waitFor(id, job => job.suspendedTasks === 2);
    await lab.orchestrator.skip(id, ['s1-f1']);
    await assert.rejects(lab.orchestrator.retry(id, ['s1-f1']), /s1-f1 is skipped, not suspended/);
    assert.equal((await lab.orchestrator.getJob(id)).status, 'needs-attention');
});

serverTest('a failing script is suspended, and runs again without rendering frames again', {}, async lab => {
    let isFixed = false;
    lab.run = async id => {
        if (id.endsWith('encode.sh') && !isFixed) throw new Error('no encoder');
    };
    const id = await lab.orchestrator.submit(defineJob({scripts: {sequence: {post: [script('encode')]}}}));
    await lab.waitFor(id, job => job.status === 'needs-attention');
    const {suspended} = await lab.orchestrator.getJob(id);
    assert.deepEqual([suspended[0].id, suspended[0].error, suspended[0].label], ['s1-post-1', 'no encoder', 'post script encode.sh']);
    isFixed = true;
    await lab.orchestrator.retry(id, ['s1-post-1']);
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(lab.log.filter(entry => entry.startsWith('a/')).length, 3);
});

serverTest('stopping a worker does not use up a run', {}, async lab => {
    let runs = 0;
    lab.run = async () => {
        runs++;
        if (runs <= 5) throw workerStopped();
        if (runs <= 7) throw new Error('blip');
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(1)}));
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(runs, 8);
    const {tasks} = await lab.orchestrator.listTasks(id, {sequence: 1});
    assert.equal(tasks[0].runs, 3);
});

serverTest('a task that machines keep handing back uses no runs, however often it happens', {workers: {'execute-general': 1}}, async lab => {
    let runs = 0;
    lab.run = async () => {
        if (++runs === 2) throw new Error('blip');
        if (runs <= 150) throw workerStopped();
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(1)}));
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(runs, 151);
    const {tasks} = await lab.orchestrator.listTasks(id, {sequence: 1});
    assert.equal(tasks[0].runs, 2, 'the blip and the run that finished');
    // The task continued in new runs, so its history stays short.
    await waitFor(async () => (await lab.client.workflow.count(`WorkflowId = '${id}/s1-f1'`)).count > 1, 'a second run of the task');
});

serverTest("a task whose drive is missing says so, uses no runs, and doesn't hold up another job", {workers: {'execute-general': 1}}, async lab => {
    let isConnected = false;
    lab.run = async id => {
        if (id.startsWith('away') && !isConnected) throw driveMissing();
    };
    const id = await lab.orchestrator.submit(defineJob({seeds: ['away'], sequence: frames(1)}));
    await lab.waitFor(id, job => job.active[0]?.error === 'not connected');
    assert.equal((await lab.orchestrator.getJob(id)).active[0].runs, 0);
    const other = await lab.orchestrator.submit(defineJob({seeds: ['here'], sequence: frames(20)}));
    await lab.waitFor(other, job => job.status === 'done');
    assert.equal((await lab.orchestrator.getJob(id)).frames.done, 0);
    await waitFor(async () => lab.log.filter(name => name.startsWith('away')).length >= 2, 'another try');
    isConnected = true;
    await lab.waitFor(id, job => job.status === 'done');
    const {tasks} = await lab.orchestrator.listTasks(id, {sequence: 1});
    assert.deepEqual([tasks[0].runs, tasks[0].error], [1, null]);
});

serverTest(
    'the server knows at once that a cancelled job wants nothing more, even with no worker to pass that on',
    {workers: {'execute-general': 1}},
    async lab => {
        const infos = [];
        lab.run = async (id, params, context) => {
            infos.push(context.info);
            // Like a finished frame on a machine that is offline.
            await new Promise(resolve => setTimeout(resolve, 60_000).unref());
        };
        const {isWanted} = createServer(lab.client, lab.connection);
        const [first, second] = await Promise.all(['a', 'b'].map(seed => lab.orchestrator.submit(defineJob({seeds: [seed], sequence: frames(1)}))));
        await waitFor(async () => infos.length === 1, 'a frame to start');
        assert.equal(await isWanted(infos[0]), true);
        await lab.stopMovingJobs();
        const id = infos[0].workflowExecution.workflowId.split('/')[0];
        assert.ok([first, second].includes(id));
        await lab.client.workflow.getHandle(id).cancel();
        assert.equal(await isWanted(infos[0]), false);
        await lab.client.workflow.getHandle(infos[0].workflowExecution.workflowId).terminate();
        assert.equal(await isWanted(infos[0]), false);
    },
);

serverTest('a finished frame that waits for its drive says so', {workers: {'execute-general': 1}}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(1)}));
    await lab.waitFor(id, job => job.active[0]?.id === 's1-f1' && job.active[0].state === 'running');
    assert.equal((await lab.orchestrator.getJob(id)).active[0].waitingFor, null);
    lab.waitingFor = '/Volumes/Renders';
    await lab.waitFor(id, job => job.active[0].waitingFor === '/Volumes/Renders');
    const {tasks} = await lab.orchestrator.listTasks(id, {states: ['running']});
    assert.equal(tasks[0].waitingFor, '/Volumes/Renders');
    hold.open();
    await lab.waitFor(id, job => job.status === 'done');
});

serverTest('jobs run in the order submitted, and an urgent one waits for no more than the pool', {workers: {'execute-general': 1}}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const submit = (seed, priority) => lab.orchestrator.submit(defineJob({name: seed, seeds: [seed], priority, sequence: frames(30)}));
    const older = await submit('older', 'normal');
    await lab.waitFor(older, job => job.active.length === 10);
    const newer = await submit('newer', 'normal');
    const low = await submit('low', 'low');
    const urgent = await submit('urgent', 'high');
    await Promise.all([newer, low, urgent].map(id => folderIsMade(lab, id)));
    await waitFor(async () => (await lab.orchestrator.listJobs()).length === 4, 'every job in the list');
    assert.deepEqual(
        (await lab.orchestrator.listJobs()).map(({name}) => name),
        ['urgent', 'older', 'newer', 'low'],
    );
    assert.equal((await lab.orchestrator.getJob(urgent)).status, 'waiting');
    hold.open();
    await waitFor(async () => lab.log.length === 120, 'every frame');
    const seeds = lab.log.map(entry => entry.split('/')[0]);
    assert.ok(seeds.indexOf('urgent') <= 10, `urgent started after ${seeds.indexOf('urgent')} frames`);
    assertHandedOutBefore(seeds, 'older', 'newer');
    assertHandedOutBefore(seeds, 'newer', 'low');
});

serverTest('a job of many short sequences keeps its place in the order', {workers: {'execute-general': 10}}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const low = await lab.orchestrator.submit(defineJob({seeds: ['low'], priority: 'low', sequence: frames(30)}));
    await lab.waitFor(low, job => job.active.length === 10);
    const high = await lab.orchestrator.submit(defineJob({seeds: Array.from({length: 30}, (_, i) => `high${i}`), priority: 'high', sequence: frames(1)}));
    await folderIsMade(lab, high);
    hold.open();
    await waitFor(async () => lab.log.length === 60, 'every frame');
    const order = lab.log.map(entry => entry.startsWith('high'));
    assert.ok(order.indexOf(true) <= 10);
    const overtook = order.slice(order.indexOf(true), order.lastIndexOf(true)).filter(isHigh => !isHigh).length;
    assert.ok(overtook < 5, `${overtook} low frames ran before the last high one`);
});

serverTest(
    'a cancel that arrives while tasks are starting still ends the job as cancelled',
    {workers: {'execute-general': 10, 'execute-dedicated': 10}},
    async lab => {
        lab.run = () => new Promise(resolve => setTimeout(resolve, 20));
        const statuses = [];
        // Each tag has its own pool, so the two can take turns side by side.
        await Promise.all(
            ['general', 'dedicated'].map(async tag => {
                for (let i = 0; i < 10; i++) {
                    const id = await lab.orchestrator.submit(defineJob({tag, seeds: [tag], sequence: frames(300)}));
                    await new Promise(resolve => setTimeout(resolve, 150 + 37 * i));
                    await lab.orchestrator.cancel(id);
                    await lab.waitFor(id, job => job.finishedAt !== null, 60_000);
                    statuses.push((await lab.orchestrator.getJob(id)).status);
                }
            }),
        );
        assert.deepEqual(new Set(statuses), new Set(['cancelled']));
    },
);

serverTest('naming a task twice skips it once', {}, async lab => {
    lab.run = async id => {
        if (id.endsWith('one.sh')) throw new Error('broken');
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(1), scripts: {sequence: {post: [script('one'), script('two')]}}}));
    await lab.waitFor(id, job => job.suspendedTasks === 1);
    assert.deepEqual(await lab.orchestrator.skip(id, ['s1-post-1', 's1-post-1']), ['s1-post-1']);
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(lab.log.at(-1), script('two').path);
});

serverTest('a job can change priority while it waits', {workers: {'execute-general': 1}}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const submit = seed => lab.orchestrator.submit(defineJob({name: seed, seeds: [seed], sequence: frames(15)}));
    const first = await submit('first');
    await lab.waitFor(first, job => job.active.length === 10);
    const second = await submit('second');
    const third = await submit('third');
    await Promise.all([second, third].map(id => folderIsMade(lab, id)));
    await lab.orchestrator.setPriority(third, 'high');
    hold.open();
    await waitFor(async () => lab.log.length === 45, 'every frame');
    const seeds = lab.log.map(entry => entry.split('/')[0]);
    // Ten frames of the first job had a spot already. The urgent job goes before the rest of it.
    let started = 0;
    const order = seeds.map(seed => (seed === 'first' && ++started > 10 ? 'rest of first' : seed));
    assertHandedOutBefore(order, 'third', 'rest of first');
    assertHandedOutBefore(order, 'third', 'second');
});

serverTest('a flush gives a job submitted just now the next spots, and leaves running work alone', {workers: {'execute-general': 1}}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    assert.deepEqual(await lab.orchestrator.flush(), {released: 0, given: []});
    const older = await lab.orchestrator.submit(defineJob({name: 'older', seeds: ['older'], sequence: frames(20)}));
    await lab.waitFor(older, job => job.active.length === 10 && lab.running === 1);
    const urgent = await lab.orchestrator.submit(defineJob({name: 'urgent', seeds: ['urgent'], priority: 'urgent', sequence: frames(3)}));
    // Its folder may not be there yet.
    assert.deepEqual(await lab.orchestrator.flush(), {
        released: 9,
        given: [
            {id: urgent, name: 'urgent', priority: 'urgent', tasks: 3},
            {id: older, name: 'older', priority: 'normal', tasks: 6},
        ],
    });
    assert.deepEqual([lab.running, lab.log.length], [1, 1]);
    hold.open();
    await lab.waitFor(older, job => job.status === 'done');
    assert.deepEqual(
        lab.log.map(entry => entry.split('/')[0]),
        ['older', 'urgent', 'urgent', 'urgent', ...Array(19).fill('older')],
    );
    assert.equal(new Set(lab.log).size, 23, 'every frame ran once');
});

serverTest('a flushed task keeps its count of runs', {workers: {'execute-general': 1}}, async lab => {
    const hold = gate();
    let first;
    lab.run = async id => {
        if (first) return hold.opened;
        first = id;
        throw new Error('blip');
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(2)}));
    await lab.waitFor(id, () => lab.log.length === 2);
    assert.equal((await lab.orchestrator.flush()).released, 1);
    hold.open();
    await lab.waitFor(id, job => job.status === 'done');
    const {tasks} = await lab.orchestrator.listTasks(id, {states: ['done'], sequence: 1});
    const runs = tasks.filter(task => task.kind === 'execute').map(task => [`a/${task.frame}`, task.runs]);
    assert.deepEqual(new Map(runs).get(first), 2);
});

serverTest('flushing while tasks start and finish loses none of them', {workers: {'execute-general': 5}}, async lab => {
    lab.run = () => new Promise(resolve => setTimeout(resolve, 60));
    const ids = [];
    for (const priority of ['low', 'normal', 'urgent']) {
        ids.push(await lab.orchestrator.submit(defineJob({seeds: [priority], priority, sequence: frames(40)})));
        await lab.orchestrator.flush();
    }
    for (let i = 0; i < 3; i++) await lab.orchestrator.flush();
    for (const id of ids) {
        await lab.waitFor(id, job => job.status === 'done');
        const {tasks} = await lab.orchestrator.listTasks(id, {states: ['done'], sequence: 1, limit: 100});
        const executed = tasks.filter(task => task.kind === 'execute');
        assert.deepEqual([executed.length, new Set(executed.map(task => task.runs))], [40, new Set([1])]);
    }
    await lab.checkHistories();
});

serverTest('a paused job finishes what it started and nothing more, until it is resumed', {workers: {'execute-general': 2}}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(30)}));
    await lab.waitFor(id, job => job.active.length === 10);
    await lab.orchestrator.pause(id);
    hold.open();
    await lab.waitFor(id, job => job.frames.done === 10 && job.status === 'paused');
    // Another job gets the spots the paused one doesn't want.
    const other = await lab.orchestrator.submit(defineJob({seeds: ['b']}));
    await lab.waitFor(other, job => job.status === 'done');
    assert.equal(lab.log.filter(entry => entry.startsWith('a/')).length, 10);
    await lab.orchestrator.resume(id);
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(new Set(lab.log).size, 33);
});

serverTest('cancelling a job stops its running work and gives back its spots', {workers: {'execute-general': 2}}, async lab => {
    let stopped = 0;
    let runs = 0;
    lab.run = async (id, _, context) => {
        if (!id.startsWith('a/') || ++runs === 1) return;
        await context.cancelled.catch(err => {
            stopped++;
            throw err;
        });
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(30)}));
    await lab.waitFor(id, job => job.frames.done === 1 && job.active.filter(task => task.state === 'running').length === 2);
    const active = (await lab.orchestrator.getJob(id)).active.find(task => task.state === 'running');
    const running = await lab.orchestrator.listTasks(id, {states: ['running']});
    assert.equal(running.total, 2);
    assert.ok(running.tasks.every(task => task.machine && task.startedAt));
    assert.ok(active.machine);
    assert.ok(active.startedAt);
    const other = await lab.orchestrator.submit(defineJob({seeds: ['b'], sequence: frames(12)}));
    await lab.orchestrator.cancel(id);
    await lab.waitFor(id, job => job.status === 'cancelled');
    // A queued frame can start on the machine a stopped one leaves, before its own cancel arrives.
    assert.ok(stopped >= 2);
    assert.equal(stopped, runs - 1, 'every frame that started was stopped');
    const job = await lab.orchestrator.getJob(id);
    assert.equal(job.frames.done, 1);
    assert.equal(job.active.length, 0);
    assert.equal(job.definition.name, 'test');
    await lab.waitFor(other, job => job.status === 'done');
    await assert.rejects(lab.orchestrator.cancel(id), /already ended \(cancelled\)/);
});

serverTest('a job that is terminated gives back its spots, and its work stops', {workers: {'execute-general': 2}, lostWorkCheckInterval: 1000}, async lab => {
    let stopped = 0;
    lab.run = async (id, _, context) => {
        if (!id.startsWith('a/')) return;
        await context.cancelled.catch(err => {
            stopped++;
            throw err;
        });
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(30)}));
    await lab.waitFor(id, job => job.active.filter(task => task.state === 'running').length === 2);
    await lab.client.workflow.getHandle(id).terminate();
    const other = await lab.orchestrator.submit(defineJob({seeds: ['b'], sequence: frames(12)}));
    await lab.waitFor(other, job => job.status === 'done');
    await waitFor(async () => lab.running === 0, 'the work to stop');
    assert.ok(stopped >= 2);
    assert.equal((await lab.orchestrator.getJob(id)).status, 'failed');
});

serverTest('a task whose job ended before it could be reported is stopped', {workers: {'execute-general': 1}, lostWorkCheckInterval: 1000}, async lab => {
    const known = await lab.orchestrator.submit(defineJob());
    await lab.waitFor(known, job => job.status === 'done');
    // Stands in for a task that the queue never heard about. It waits for a dedicated worker, and there is none.
    await lab.client.workflow.start('task', {
        workflowId: `${known}/unknown`,
        taskQueue: 'core',
        args: [
            {
                jobId: known,
                id: 'unknown',
                start: 1,
                priorityKey: 3,
                work: {kind: 'execute', params: {tag: 'dedicated', seed: 'x', frame: {index: 1}}},
            },
        ],
        memo: {job: known},
    });
    const terminated = await lab.orchestrator.submit(defineJob({seeds: ['b'], sequence: frames(30)}));
    await lab.waitFor(terminated, job => job.frames.done > 0);
    await lab.client.workflow.getHandle(terminated).terminate();
    await waitFor(
        async () => (await lab.client.workflow.getHandle(`${known}/unknown`).describe()).status.name === 'CANCELLED',
        'the unknown task to be stopped',
    );
});

serverTest('a task that is terminated is suspended, and can be retried', {lostWorkCheckInterval: 1000}, async lab => {
    const hold = gate();
    lab.run = async id => {
        if (id === 'a/2') await hold.opened;
    };
    const id = await lab.orchestrator.submit(defineJob());
    await lab.waitFor(id, job => job.frames.done === 2 && job.active[0]?.state === 'running');
    await lab.client.workflow.getHandle(`${id}/s1-f2`).terminate();
    await lab.waitFor(id, job => job.status === 'needs-attention');
    assert.match((await lab.orchestrator.getJob(id)).suspended[0].error, /ended outside the Orchestrator/);
    hold.open();
    await lab.orchestrator.retry(id);
    await lab.waitFor(id, job => job.status === 'done');
});

serverTest('a task that the server has not created yet does not count as lost', {workers: {'execute-general': 1}, lostWorkCheckInterval: 200}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(1)}));
    await lab.waitFor(id, job => job.active[0]?.id === 's1-f1' && job.active[0].state === 'running');
    const isCountedAsLost = async () => {
        const {events} = await lab.client.workflow.getHandle(id).fetchHistory();
        const signals = events.map(event => event.workflowExecutionSignaledEventAttributes).filter(signal => signal?.signalName === 'tasksLost');
        return signals.some(({input}) => Buffer.from(input.payloads[0].data).toString().includes('s1-f2'));
    };
    const report = starting => ({
        id,
        priority: 'normal',
        submittedAt: new Date().toISOString(),
        waiting: perPool(() => 0),
        held: {...perPool(() => []), 'execute-general': [`${id}/s1-f2`]},
        starting,
        queueStartedAt: 0,
        received: perPool(() => 0),
    });
    const queue = lab.client.workflow.getHandle('orchestrator-queue');
    await queue.signal('jobReported', report([`${id}/s1-f2`]));
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(await isCountedAsLost(), false);
    // Once its start is confirmed, a task that can't be found really is gone.
    await waitFor(async () => {
        await queue.signal('jobReported', report([]));
        return isCountedAsLost();
    }, 'the job to hear about it');
    hold.open();
    await lab.waitFor(id, job => job.status === 'done');
});

serverTest('a job can be viewed while its script runs', {}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const id = await lab.orchestrator.submit(defineJob({scripts: {work: {pre: [script('prepare')]}}}));
    await lab.waitFor(id, job => job.active[0]?.state === 'running');
    // By now it has said that it's still running, which it does without any details.
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal((await lab.orchestrator.getJob(id)).active[0].state, 'running');
    hold.open();
    await lab.waitFor(id, job => job.status === 'done');
});

serverTest('a full dedicated pool without a worker for it does not delay other work', {workers: {'execute-general': 2, script: 2}}, async lab => {
    const dedicated = await lab.orchestrator.submit(defineJob({tag: 'dedicated', priority: 'high', sequence: frames(40)}));
    await lab.waitFor(dedicated, job => job.active.length === 10);
    const general = await lab.orchestrator.submit(defineJob({seeds: ['b'], sequence: frames(12), scripts: {work: {post: [script('encode')]}}}));
    await lab.waitFor(general, job => job.status === 'done');
    assert.equal((await lab.orchestrator.getJob(dedicated)).frames.done, 0);
});

serverTest('one stuck frame does not leave the other workers idle', {workers: {'execute-general': 2}}, async lab => {
    const hold = gate();
    lab.run = async id => {
        if (id === 'a/1') await hold.opened;
    };
    const id = await lab.orchestrator.submit(defineJob({seeds: ['a', 'b', 'c'], sequence: frames(15)}));
    await lab.waitFor(id, job => job.frames.done === 44);
    hold.open();
    await lab.waitFor(id, job => job.status === 'done');
});

serverTest('a job and its order survive the workers restarting', {workers: {'execute-general': 2}}, async lab => {
    const first = await lab.orchestrator.submit(defineJob({sequence: frames(60)}));
    // Jobs submitted together can reach the queue in either order.
    await lab.waitFor(first, job => job.frames.active + job.frames.done > 0);
    const second = await lab.orchestrator.submit(defineJob({seeds: ['b'], sequence: frames(20)}));
    await lab.waitFor(first, job => job.frames.done >= 15);
    await lab.stopWorkers();
    assert.equal((await lab.orchestrator.listJobs()).length, 2);
    await lab.startWorkers();
    await lab.waitFor(second, job => job.status === 'done');
    await lab.waitFor(first, job => job.status === 'done');
    assertHandedOutBefore(
        lab.log.map(entry => entry[0]),
        'a',
        'b',
    );
    assert.equal(lab.log.length, 80);
    assert.equal(new Set(lab.log).size, 80);
});

serverTest('a new queue picks up the jobs that are already open', {workers: {'execute-general': 1}}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(25)}));
    await lab.waitFor(id, job => job.active.length === 10);
    // This one holds no spot, so it has nothing to tell a new queue unless it's asked.
    const waiting = await lab.orchestrator.submit(defineJob({seeds: ['b']}));
    await lab.waitFor(waiting, job => job.status === 'waiting');
    // Let the old queue hear from it first, because a message that fails is sent again.
    await new Promise(resolve => setTimeout(resolve, 1500));
    await lab.client.workflow.getHandle('orchestrator-queue').terminate();
    await ensureQueue(lab.client);
    hold.open();
    await lab.waitFor(id, job => job.status === 'done');
    await lab.waitFor(waiting, job => job.status === 'done');
    assert.equal(new Set(lab.log).size, 28);
    assert.equal(lab.log.length, 28);
});

serverTest('a long job continues in new runs, and each frame still runs once', {workers: {'execute-general': 20, script: 1}}, async lab => {
    const id = await lab.orchestrator.submit(defineJob({seeds: ['a', 'b'], sequence: frames(75), scripts: {sequence: {post: [script('encode')]}}}));
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(lab.log.length, 152);
    assert.equal(new Set(lab.log.filter(entry => entry !== script('encode').path)).size, 150);
    assert.ok(lab.mostRunning <= 11, `${lab.mostRunning} ran at once`);
    for (const workflow of [id, 'orchestrator-queue']) {
        const {raw} = await lab.client.workflow.getHandle(workflow).describe();
        assert.notEqual(raw.workflowExecutionInfo.firstRunId, raw.workflowExecutionInfo.execution.runId, `${workflow} continued in a new run`);
    }
    // The queue still knows its version, so it isn't replaced by mistake.
    await ensureQueue(lab.client);
});

serverTest('a job from another version is found and named', {workers: {}}, async lab => {
    const id = await lab.orchestrator.submit(defineJob({name: 'current'}));
    await waitFor(async () => (await lab.orchestrator.listJobs()).length === 1, 'the current job');
    assert.deepEqual(await findJobsFromOtherVersions(lab.client), []);
    await lab.client.workflow.start('job', {
        workflowId: 'old',
        taskQueue: 'nobody',
        args: [{}],
        memo: {version: '0.1.0', summary: {id: 'old', name: 'poster'}},
    });
    await lab.client.workflow.start('renderFrames', {workflowId: 'older', taskQueue: 'nobody', args: [{}]});
    await waitFor(async () => (await findJobsFromOtherVersions(lab.client)).length === 2, 'both old jobs');
    const found = await findJobsFromOtherVersions(lab.client);
    assert.deepEqual(
        found.sort((a, b) => a.id.localeCompare(b.id)),
        [
            {id: 'old', name: 'poster', version: '0.1.0'},
            {id: 'older', name: 'renderFrames', version: 'an earlier version'},
        ],
    );
    await lab.orchestrator.cancel(id);
});

serverTest('submitting to a queue of another version is refused, and a worker replaces it', {workers: {}}, async lab => {
    await lab.client.workflow.getHandle('orchestrator-queue').terminate();
    await lab.client.workflow.start('queue', {workflowId: 'orchestrator-queue', taskQueue: 'nobody', args: [{}], memo: {version: '0.1.0'}});
    await assert.rejects(lab.orchestrator.submit(defineJob()), /The workers run Orchestrator 0\.1\.0/);
    await ensureQueue(lab.client, {replaceOtherVersion: true});
    const id = await lab.orchestrator.submit(defineJob());
    await lab.waitFor(id, job => job.active.length === 3);
    await lab.orchestrator.cancel(id);
});

serverTest('a job with nobody to answer says so', {workers: {}}, async lab => {
    const id = await lab.orchestrator.submit(defineJob({name: 'waiting'}));
    await lab.stopWorkers();
    await waitFor(async () => (await lab.orchestrator.listJobs())[0]?.name === 'waiting', 'the job in the list');
    await assert.rejects(lab.orchestrator.pause(id), /No worker answered|There is no|no poller/i);
    await lab.client.workflow.getHandle(id).terminate();
    const job = await lab.orchestrator.getJob(id);
    assert.deepEqual([job.status, job.definition.name, job.frames.total], ['failed', 'waiting', 3]);
});

serverTest('giving up on a question that no worker answers leaves nothing behind that crashes later', {}, async lab => {
    // Temporal's client keeps asking about a job that no worker has seen.
    await lab.stopWorkers();
    const id = await lab.orchestrator.submit(defineJob());
    const asking = new Orchestrator(new Client({connection: await Connection.connect({address: server.address}), namespace: lab.client.options.namespace}));
    await assert.rejects(asking.listTasks(id), /No worker answered/);
    await asking.close();
    // The Temporal client asks again after a moment, and an error there would fail this test.
    await new Promise(resolve => setTimeout(resolve, 1000));
});

describe('jobs on a temporary Temporal server', {concurrency: Math.min(8, os.availableParallelism())}, () => {
    before(async () => {
        server = await startLabServer(Object.keys(tests));
    });
    after(() => server?.stop());
    for (const [namespace, {name, options, body}] of Object.entries(tests)) {
        test(name, {timeout: 400_000}, async () => {
            const lab = await openLab(server, namespace, options);
            try {
                await body(lab);
                await lab.checkHistories();
            } finally {
                await lab.close();
            }
        });
    }
});
