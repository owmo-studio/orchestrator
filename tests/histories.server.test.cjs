const assert = require('node:assert/strict');
const {after, before, test} = require('node:test');
const {bundleWorkflowCode, Worker} = require('@temporalio/worker');
const {MAX_CACHED_WORKFLOWS} = require('../src/constants');
const {startServer} = require('./helpers/server.cjs');

let server;
let stopWorker;
before(async () => {
    server = await startServer();
});
after(async () => {
    await stopWorker?.();
    await server?.teardown();
});

// If workers keep copies of workflows, this fails about half the time. See MAX_CACHED_WORKFLOWS.
test('a question asked while a worker restarts does not put a workflow out of step with its history', {timeout: 120_000}, async () => {
    const workflowBundle = await bundleWorkflowCode({workflowsPath: require.resolve('./helpers/counterWorkflow.cjs')});
    const startWorker = async () => {
        const worker = await Worker.create({
            connection: server.nativeConnection,
            taskQueue: 'counters',
            workflowBundle,
            maxCachedWorkflows: MAX_CACHED_WORKFLOWS,
        });
        const done = worker.run();
        stopWorker = async () => {
            stopWorker = undefined;
            worker.shutdown();
            await done;
        };
    };

    await startWorker();
    const counters = await Promise.all(
        Array.from({length: 8}, (_, i) => server.client.workflow.start('counter', {workflowId: `counter-${i}`, taskQueue: 'counters'})),
    );
    await Promise.all(counters.map(counter => counter.query('count')));
    await stopWorker();

    // The questions wait for a worker, and signals keep arriving in the meantime.
    const questions = counters.map(counter => counter.query('count'));
    await new Promise(resolve => setTimeout(resolve, 200));
    let isRestarting = true;
    const signals = counters.map(async counter => {
        for (let i = 0; isRestarting && i < 1000; i++) await counter.signal('add');
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    await startWorker();
    await Promise.all(questions);
    await new Promise(resolve => setTimeout(resolve, 300));
    isRestarting = false;
    await Promise.all(signals);
    await Promise.all(counters.map(counter => counter.signal('stop')));
    await Promise.all(counters.map(counter => counter.result()));
    await stopWorker();

    const histories = await Promise.all(counters.map(async counter => ({workflowId: counter.workflowId, history: await counter.fetchHistory()})));
    const outOfStep = [];
    for await (const {workflowId, error} of Worker.runReplayHistories({workflowBundle}, histories)) if (error) outOfStep.push(workflowId);
    assert.deepEqual(outOfStep, []);
});
