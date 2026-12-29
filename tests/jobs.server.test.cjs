const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {after, before, describe, test} = require('node:test');
const {Client, Connection} = require('@temporalio/client');
const {VERSION} = require('../src/common/version');
const {perPool} = require('../src/jobs/allocator');
const {checkJob} = require('../src/jobs/jobFile');
const {ensureQueue, findJobsFromOtherVersions} = require('../src/jobs/lookup');
const {Orchestrator} = require('../src/jobs/orchestrator');
const {JobPlan} = require('../src/jobs/plan');
const {createServer} = require('../src/workers/server');
const {writeArtwork} = require('./helpers/artwork.cjs');
const {defineJob, frames, OUTPUT_PATH, script} = require('./helpers/jobs.cjs');
const {gate, openLab, startLabServer, waitFor, workerStopped} = require('./helpers/server.cjs');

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

// Continues a job of one frame that already failed a number of times, as a job does in a new run.
async function continueFailing(lab, {failures, retryAt, ...overrides}) {
    const definition = defineJob({sequence: frames(1), ...overrides});
    const plan = new JobPlan(definition);
    plan.finish(plan.take('setup').id, {machine: 'fake', startedAt: 1, finishedAt: 2});
    for (let i = 0; i < failures; i++) {
        plan.endWaits(Infinity);
        plan.fail(plan.take('execute-general').id, {message: 'bad artwork', machine: 'fake', failedAt: 0});
    }
    plan.state.sequences[0].frames[0].retryAt = retryAt;
    const carried = {plan: plan.state, priority: 'normal', paused: false, submittedAt: new Date().toISOString(), queueStartedAt: 0, received: perPool(() => 0)};
    const id = `failing-${failures}`;
    await lab.client.workflow.start('job', {workflowId: id, taskQueue: 'core', args: [{definition, version: VERSION, carried}], memo: {version: VERSION}});
    return id;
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
    assert.deepEqual(lab.fullLog.slice(0, 3), [`folder ${OUTPUT_PATH}`, 'w1.sh', `folder ${OUTPUT_PATH}/a`]);
    assert.deepEqual(lab.fullLog.slice(-2), ['encode.sh', 'w2.sh']);
    assert.equal(lab.fullLog.length, 11);
    const {submittedAt} = lab.folders[0].jobFile;
    assert.ok(Date.parse(submittedAt) > 0);
    assert.deepEqual(lab.folders, [{path: OUTPUT_PATH, jobFile: {format: 2, id, submittedAt, ...checkJob(definition)}}, {path: `${OUTPUT_PATH}/a`}]);
    assert.equal(received['a/1'].timeout, 2 * 60 * 1000);
    const job = await lab.orchestrator.getJob(id);
    assert.deepEqual(job.frames, {total: 3, waiting: 0, active: 0, failing: 0, skipped: 0, done: 3});
    assert.ok(job.finishedAt);
    const {tasks} = await lab.orchestrator.listTasks(id, {states: ['done']});
    assert.equal(tasks.length, 11);
    assert.ok(tasks.every(task => task.machine === 'fake' && task.failures === 0));
    await waitFor(async () => (await lab.orchestrator.listJobs({finished: true}))[0]?.status === 'done', 'the finished job in the list');
    assert.deepEqual(await lab.orchestrator.listJobs(), []);
});

serverTest('a failed frame gives up its spot and waits, and only it runs again', {}, async lab => {
    let isFixed = false;
    lab.run = async id => {
        if (id === 'a/2' && !isFixed) throw new Error('bad artwork');
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(20), scripts: {sequence: {post: [script('encode')]}}}));
    await lab.waitFor(id, job => job.frames.done === 19);
    const {status, failingTasks, failing, active} = await lab.orchestrator.getJob(id);
    assert.deepEqual([status, failingTasks, active], ['needs-attention', 1, []]);
    const [{retryAt, finishedAt, ...frame}] = failing;
    assert.deepEqual(
        [frame.id, frame.state, frame.failures, frame.error, frame.outputPath],
        ['s1-f2', 'failing', 1, 'bad artwork', `${OUTPUT_PATH}/a.0002.png`],
    );
    assert.equal(Date.parse(retryAt) - Date.parse(finishedAt), 60_000);
    assert.equal(lab.log.filter(entry => entry === 'a/2').length, 1);
    assert.ok(!lab.log.includes('encode.sh'), 'the encode waits for the frame');
    await assert.rejects(lab.orchestrator.retry(id, ['s1-f3']), /s1-f3 is done, not failing/);

    isFixed = true;
    const countBefore = lab.log.length;
    assert.deepEqual(await lab.orchestrator.retry(id), ['s1-f2']);
    await lab.waitFor(id, job => job.status === 'done');
    assert.deepEqual(lab.log.slice(countBefore), ['a/2', 'encode.sh']);
    await assert.rejects(lab.orchestrator.retry(id), /already ended \(done\)/);
});

serverTest('a wait carries on in a new run of its job, ends by itself, and is twice as long the next time', {}, async lab => {
    const startedAt = [];
    lab.run = async () => {
        startedAt.push(Date.now());
        throw new Error('still bad');
    };
    const retryAt = Date.now() + 5000;
    const id = await continueFailing(lab, {failures: 3, retryAt});
    await lab.waitFor(id, job => job.failing[0]?.retryAt === new Date(retryAt).toISOString() && job.status === 'needs-attention');
    await lab.waitFor(id, job => job.failing[0]?.failures === 4);
    assert.equal(startedAt.length, 1);
    assert.ok(startedAt[0] >= retryAt, `${retryAt - startedAt[0]} ms early`);
    const [task] = (await lab.orchestrator.getJob(id)).failing;
    assert.equal(Date.parse(task.retryAt) - Date.parse(task.finishedAt), 8 * 60_000);
});

serverTest('one retry ends the waits in every job, except in one that was cancelled', {}, async lab => {
    let isFixed = false;
    lab.run = async id => {
        if (!isFixed && !id.startsWith('fine')) throw new Error('no network');
    };
    assert.deepEqual(await lab.orchestrator.retryAll(), []);
    const submit = (seed, priority) => lab.orchestrator.submit(defineJob({name: seed, seeds: [seed], priority}));
    const low = await submit('low', 'low');
    const high = await submit('high', 'high');
    const cancelled = await submit('cancelled', 'normal');
    const fine = await submit('fine', 'normal');
    for (const id of [low, high, cancelled]) await lab.waitFor(id, job => job.failingTasks === 3);
    await lab.waitFor(fine, job => job.status === 'done');
    await lab.orchestrator.cancel(cancelled);
    await waitFor(async () => (await lab.orchestrator.listJobs()).filter(job => job.failingTasks === 3).length === 2, 'the list of jobs');

    isFixed = true;
    assert.deepEqual(await lab.orchestrator.retryAll(), [
        {id: high, name: 'high', priority: 'high', tasks: 3},
        {id: low, name: 'low', priority: 'low', tasks: 3},
    ]);
    for (const id of [low, high]) await lab.waitFor(id, job => job.status === 'done');
    assert.equal(lab.log.filter(entry => entry.startsWith('low')).length, 6);
    assert.equal(lab.log.filter(entry => entry.startsWith('cancelled')).length, 3);
});

serverTest('a skipped encode also skips the script that deletes its frames, and only in its own sequence', {}, async lab => {
    const ran = [];
    lab.run = async (id, params) => {
        if (!id.endsWith('.sh')) return;
        const name = `${params.variables.SEED || 'job'} ${id}`;
        ran.push(name);
        if (name === 'a encode.sh') throw new Error('no encoder');
    };
    const post = [script('encode'), script('delete-frames')];
    const id = await lab.orchestrator.submit(defineJob({seeds: ['a', 'b'], scripts: {sequence: {post}, work: {post: [script('upload')]}}}));
    await lab.waitFor(id, job => job.failingTasks === 1 && job.sequences[1].status === 'done');
    const expected = ['s1-post-1', 's1-post-2', 'post-1'];
    const preview = await lab.orchestrator.previewSkip(id, ['s1-post-1']);
    assert.deepEqual([preview.tasks.map(task => task.id), preview.total], [expected, 3]);
    await assert.rejects(lab.orchestrator.previewSkip(id, ['s1-f1']), /s1-f1 is done, not failing/);

    assert.deepEqual(await lab.orchestrator.skip(id, ['s1-post-1']), ['s1-post-1']);
    await lab.waitFor(id, job => job.status === 'done');
    assert.deepEqual(ran.sort(), ['a encode.sh', 'b delete-frames.sh', 'b encode.sh']);
    const job = await lab.orchestrator.getJob(id);
    assert.deepEqual(
        job.skipped.map(task => task.id),
        expected,
    );
    assert.deepEqual([job.frames.done, job.failingTasks], [6, 0]);
});

serverTest('a failing frame can be skipped while it runs again, which stops it', {}, async lab => {
    let wasStopped = false;
    lab.run = async (id, params, context) => {
        await context.cancelled.catch(() => (wasStopped = true));
    };
    const id = await continueFailing(lab, {failures: 2, retryAt: Date.now(), scripts: {sequence: {post: [script('encode')]}}});
    await lab.waitFor(id, job => job.failing[0]?.state === 'running' && job.status === 'needs-attention');
    assert.deepEqual(await lab.orchestrator.skip(id), ['s1-f1']);
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(wasStopped, true);
    assert.deepEqual(lab.log, ['a/1']);
    assert.equal((await lab.orchestrator.getJob(id)).frames.skipped, 1);
});

serverTest('a skipped frame cannot be retried while its job is still open', {}, async lab => {
    lab.run = async id => {
        if (id === 'a/1' || id === 'a/2') throw new Error('bad artwork');
    };
    const id = await lab.orchestrator.submit(defineJob());
    await lab.waitFor(id, job => job.failingTasks === 2);
    await lab.orchestrator.skip(id, ['s1-f1']);
    await assert.rejects(lab.orchestrator.retry(id, ['s1-f1']), /s1-f1 is skipped, not failing/);
    assert.equal((await lab.orchestrator.getJob(id)).status, 'needs-attention');
});

serverTest('a failing script runs again without rendering frames again', {}, async lab => {
    let isFixed = false;
    lab.run = async id => {
        if (id.endsWith('encode.sh') && !isFixed) throw new Error('no encoder');
    };
    const id = await lab.orchestrator.submit(defineJob({scripts: {sequence: {post: [script('encode')]}}}));
    await lab.waitFor(id, job => job.status === 'needs-attention');
    const {failing} = await lab.orchestrator.getJob(id);
    assert.deepEqual([failing[0].id, failing[0].error, failing[0].label], ['s1-post-1', 'no encoder', 'post script encode.sh']);
    isFixed = true;
    await lab.orchestrator.retry(id, ['s1-post-1']);
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(lab.log.filter(entry => entry.startsWith('a/')).length, 3);
});

serverTest(
    'a task that machines hand back goes on at once and never counts as failed, however often it happens',
    {workers: {'execute-general': 1}},
    async lab => {
        let runs = 0;
        lab.run = async () => {
            if (++runs <= 150) throw workerStopped();
        };
        const id = await lab.orchestrator.submit(defineJob({sequence: frames(1)}));
        await lab.waitFor(id, job => job.status === 'done');
        assert.equal(runs, 151);
        const {tasks} = await lab.orchestrator.listTasks(id, {sequence: 1});
        assert.equal(tasks[0].failures, 0);
        // The task continued in new runs, so its history stays short.
        await waitFor(async () => (await lab.client.workflow.count(`WorkflowId = '${id}/s1-f1'`)).count > 1, 'a second run of the task');
    },
);

serverTest('a job whose frames all fail gives up its spots, so another job carries on', {workers: {'execute-general': 1}}, async lab => {
    lab.run = async id => {
        if (id.startsWith('away')) throw new Error('/Volumes/Renders is not connected to this machine');
    };
    const away = await lab.orchestrator.submit(defineJob({seeds: ['away'], priority: 'urgent', sequence: frames(15)}));
    const here = await lab.orchestrator.submit(defineJob({seeds: ['here'], sequence: frames(15)}));
    await lab.waitFor(here, job => job.status === 'done');
    const job = await lab.orchestrator.getJob(away);
    assert.deepEqual([job.frames.failing, job.active], [15, []]);
    assert.equal(lab.log.length, 30);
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
        const id = infos[0].workflowExecution.workflowId.split('/')[0];
        assert.equal(await isWanted(infos[0], id), true);
        await lab.stopMovingJobs();
        assert.ok([first, second].includes(id));
        await lab.client.workflow.getHandle(id).cancel();
        assert.equal(await isWanted(infos[0], id), false);
        await lab.client.workflow.getHandle(infos[0].workflowExecution.workflowId).terminate();
        assert.equal(await isWanted(infos[0], id), false);
    },
);

serverTest('the server still wants a frame that was handed out again', {}, async lab => {
    const {isWanted} = createServer(lab.client, lab.connection);
    const wanted = [];
    lab.run = async (id, params, context, origin) => {
        wanted.push([origin.jobId, origin.taskId, origin.run, await isWanted(context.info, origin.jobId)]);
        if (wanted.length === 1) throw new Error('blip');
    };
    const id = await lab.orchestrator.submit(defineJob({sequence: frames(1)}));
    await lab.waitFor(id, job => job.failingTasks === 1);
    await lab.orchestrator.retry(id);
    await lab.waitFor(id, job => job.status === 'done');
    assert.deepEqual(wanted, [
        [id, 's1-f1', 1, true],
        [id, 's1-f1', 1, true],
    ]);
});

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
    await lab.waitFor(id, job => job.failingTasks === 1);
    assert.deepEqual(await lab.orchestrator.skip(id, ['s1-post-1', 's1-post-1']), ['s1-post-1']);
    await lab.waitFor(id, job => job.status === 'done');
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

serverTest('a flushed task keeps its count of failures', {workers: {'execute-general': 1}}, async lab => {
    const hold = gate();
    lab.run = () => hold.opened;
    const busy = await lab.orchestrator.submit(defineJob({seeds: ['busy'], sequence: frames(1)}));
    await lab.waitFor(busy, job => job.active[0]?.state === 'running');
    const id = await continueFailing(lab, {failures: 2, retryAt: Date.now()});
    const readQueue = () => lab.client.workflow.getHandle('orchestrator-queue').query('getSpots');
    await waitFor(async () => (await readQueue()).jobs.some(job => job.id === id && job.held['execute-general'].length === 1), 'the frame to get a spot');
    assert.equal((await lab.orchestrator.flush()).released, 1);
    hold.open();
    await lab.waitFor(id, job => job.status === 'done');
    const {tasks} = await lab.orchestrator.listTasks(id, {states: ['done'], sequence: 1});
    assert.equal(tasks[0].failures, 2);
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
        assert.deepEqual([executed.length, new Set(executed.map(task => task.failures))], [40, new Set([0])]);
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

serverTest('a task that is terminated counts as failed, and can be retried', {lostWorkCheckInterval: 1000}, async lab => {
    const hold = gate();
    lab.run = async id => {
        if (id === 'a/2') await hold.opened;
    };
    const id = await lab.orchestrator.submit(defineJob());
    await lab.waitFor(id, job => job.frames.done === 2 && job.active[0]?.state === 'running');
    await lab.client.workflow.getHandle(`${id}/s1-f2`).terminate();
    await lab.waitFor(id, job => job.status === 'needs-attention');
    assert.match((await lab.orchestrator.getJob(id)).failing[0].error, /ended outside the Orchestrator/);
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
    let hasFailed = false;
    lab.run = async id => {
        if (id !== 'a/3' || hasFailed) return;
        hasFailed = true;
        throw new Error('blip');
    };
    const id = await lab.orchestrator.submit(defineJob({seeds: ['a', 'b'], sequence: frames(75), scripts: {sequence: {post: [script('encode')]}}}));
    await lab.waitFor(id, job => job.failingTasks === 1);
    const {retryAt} = (await lab.orchestrator.getJob(id)).failing[0];
    await lab.waitFor(id, job => job.sequences[1].status === 'done');
    assert.equal((await lab.orchestrator.getJob(id)).failing[0]?.retryAt, retryAt, 'its wait goes on');
    await lab.orchestrator.retry(id);
    await lab.waitFor(id, job => job.status === 'done');
    assert.equal(lab.log.length, 153);
    assert.equal(new Set(lab.log.filter(entry => entry !== 'encode.sh')).size, 150);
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

serverTest('the files that a job brings along stay until it has ended, and are then deleted', {}, async lab => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-files-test-')));
    try {
        writeArtwork(path.join(folder, 'site'));
        fs.mkdirSync(path.join(folder, 'project'));
        const received = [];
        let isBroken = true;
        lab.run = async (id, params) => {
            received.push(params);
            assert.ok(fs.existsSync(params.payloadPath), 'the files are there for every run');
            if (isBroken) throw new Error('bad artwork');
        };
        const outputPath = path.join(folder, 'project/job');
        const renderer = {type: 'browser', devicePixelRatio: 1, folder: path.join(folder, 'site'), page: '/?colour=blue'};
        const submit = () => lab.orchestrator.submit(defineJob({outputPath, renderer, sequence: frames(2)}));
        const listFiles = () => fs.readdirSync(path.join(folder, 'project/.payloads'));

        const [failing, cancelled] = [await submit(), await submit()];
        for (const id of [failing, cancelled]) await lab.waitFor(id, job => job.failingTasks === 2);
        assert.deepEqual(listFiles().sort(), [`${failing}.zip`, `${cancelled}.zip`].sort());
        assert.deepEqual([received[0].url, path.dirname(received[0].payloadPath)], ['/?colour=blue', path.join(folder, 'project/.payloads')]);

        await lab.orchestrator.cancel(cancelled);
        await waitFor(() => listFiles().length === 1, 'the files of the cancelled job to go');
        assert.deepEqual(listFiles(), [`${failing}.zip`]);
        await lab.orchestrator.pause(failing);
        await lab.orchestrator.resume(failing);
        assert.deepEqual(listFiles(), [`${failing}.zip`]);

        isBroken = false;
        await lab.orchestrator.retry(failing);
        await lab.waitFor(failing, job => job.status === 'done');
        await waitFor(() => listFiles().length === 0, 'the files of the finished job to go');
    } finally {
        fs.rmSync(folder, {recursive: true, force: true});
    }
});

serverTest('a job that the server refuses leaves no files behind', {}, async lab => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-files-test-')));
    try {
        writeArtwork(path.join(folder, 'site'));
        const renderer = {type: 'browser', devicePixelRatio: 1, folder: path.join(folder, 'site'), page: '/'};
        const start = lab.client.workflow.start;
        lab.client.workflow.start = async (type, ...rest) => {
            if (type === 'job') throw new Error('refused');
            return start.call(lab.client.workflow, type, ...rest);
        };
        await assert.rejects(lab.orchestrator.submit(defineJob({outputPath: path.join(folder, 'job'), renderer})), /refused/);
        assert.deepEqual(fs.readdirSync(path.join(folder, '.payloads')), []);
    } finally {
        fs.rmSync(folder, {recursive: true, force: true});
    }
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
