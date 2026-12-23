const {spawnSync} = require('node:child_process');
const {Client, Connection} = require('@temporalio/client');
const {ApplicationFailure, Context} = require('@temporalio/activity');
const {TestWorkflowEnvironment} = require('@temporalio/testing');
const {bundleWorkflowCode, NativeConnection, Runtime, Worker} = require('@temporalio/worker');
const activities = require('../../src/activities');
const {MAX_CACHED_WORKFLOWS, MAX_WORKFLOW_TASKS} = require('../../src/constants');
const {ensureQueue} = require('../../src/jobs/lookup');
const {Orchestrator} = require('../../src/jobs/orchestrator');

const TASK_QUEUES = {capture: 'capture', captureHeavy: 'capture-heavy', script: 'script'};
// Long, because GitHub's machines are slow. It only matters when something hangs.
const WAIT_LIMIT_MS = 150_000;
const SERVER_SETTINGS = ['matching.numTaskqueueReadPartitions=1', 'matching.numTaskqueueWritePartitions=1'];

// A temporary Temporal server on a free port. It never uses a server that is already running.
async function startServer({namespaces = []} = {}) {
    Runtime.install({logger: {log() {}, trace() {}, debug() {}, info() {}, warn() {}, error() {}}});
    const installed = spawnSync('which', ['temporal'], {encoding: 'utf8'}).stdout.trim();
    return TestWorkflowEnvironment.createLocal({
        server: {
            executable: installed ? {type: 'existing-path', path: installed} : {type: 'cached-download'},
            extraArgs: [...namespaces.flatMap(name => ['--namespace', name]), ...SERVER_SETTINGS.flatMap(value => ['--dynamic-config-value', value])],
        },
    });
}

// A server with a namespace for each test, and the workflows ready to run.
async function startLabServer(namespaces) {
    const [environment, workflowBundle] = await Promise.all([
        startServer({namespaces}),
        bundleWorkflowCode({workflowsPath: require.resolve('../../src/workflows')}),
    ]);
    return {address: environment.address, workflowBundle, stop: () => environment.teardown()};
}

// One namespace with fake frames and scripts. `run` decides what each of them does.
async function openLab(server, namespace, {run = async () => {}, workers = {capture: 4, captureHeavy: 1, script: 4}, lostWorkCheckInterval} = {}) {
    const connection = await NativeConnection.connect({address: server.address});
    const orchestrator = new Orchestrator(new Client({connection: await Connection.connect({address: server.address}), namespace}));
    // `log` has the frames and scripts in the order they started, and `fullLog` the folders too.
    const log = [];
    const fullLog = [];
    const lab = {orchestrator, connection, client: orchestrator.client, log, fullLog, folders: [], run, running: 0, mostRunning: 0, waitingFor: null};

    async function fake(id, params) {
        const context = Context.current();
        const heartbeat = setInterval(() => context.heartbeat({waitingFor: lab.waitingFor}), 100);
        const startedAt = Date.now();
        fullLog.push(id);
        log.push(id);
        lab.running++;
        lab.mostRunning = Math.max(lab.mostRunning, lab.running);
        try {
            await Promise.race([lab.run(id, params, context), context.cancelled]);
            return {machine: 'fake', startedAt, finishedAt: Date.now()};
        } finally {
            lab.running--;
            clearInterval(heartbeat);
        }
    }
    const fakes = {
        snapshotCanvasArchiveDownloads: params => fake(`${params.seed}/${params.frame.index}`, params),
        executeScript: params => fake(params.script.path, params),
        // `run` doesn't apply to folders.
        makeOutputDirectory: async params => {
            fullLog.push(`folder ${params.path}`);
            lab.folders.push(params);
            return {machine: 'fake', startedAt: Date.now(), finishedAt: Date.now()};
        },
    };

    let active = [];
    lab.startWorkers = async () => {
        const common = {connection, namespace, shutdownGraceTime: '5s', maxHeartbeatThrottleInterval: '100ms', defaultHeartbeatThrottleInterval: '100ms'};
        const created = [
            await Worker.create({
                ...common,
                taskQueue: 'core',
                maxCachedWorkflows: MAX_CACHED_WORKFLOWS,
                maxConcurrentWorkflowTaskExecutions: MAX_WORKFLOW_TASKS,
                workflowBundle: server.workflowBundle,
                activities,
            }),
            await Worker.create({...common, taskQueue: 'setup', activities: fakes}),
        ];
        for (const [type, count] of Object.entries(workers)) {
            if (count > 0)
                created.push(await Worker.create({...common, taskQueue: TASK_QUEUES[type], activities: fakes, maxConcurrentActivityTaskExecutions: count}));
        }
        active = created.map(worker => ({worker, done: worker.run()}));
    };
    // Leaves the frames and scripts running, but nobody moves their jobs along.
    lab.stopMovingJobs = async () => {
        const [{worker, done}] = active.splice(0, 1);
        worker.shutdown();
        await done;
    };
    lab.stopWorkers = async () => {
        for (const {worker} of active) if (worker.getState() === 'RUNNING') worker.shutdown();
        await Promise.all(active.map(({done}) => done));
        active = [];
    };
    // A worker rebuilds jobs and the queue from their history. If that doesn't give the same result, they are stuck.
    lab.checkHistories = async () => {
        async function* histories() {
            for await (const {workflowId, runId} of lab.client.workflow.list({query: `WorkflowType IN ('job', 'queue')`})) {
                yield {workflowId, history: await lab.client.workflow.getHandle(workflowId, runId).fetchHistory()};
            }
        }
        for await (const {workflowId, error} of Worker.runReplayHistories({workflowBundle: server.workflowBundle}, histories())) {
            if (error) throw new Error(`${workflowId} does not match its history`, {cause: error});
        }
    };
    lab.close = async () => {
        await lab.stopWorkers();
        await orchestrator.close();
        await connection.close();
    };
    lab.waitFor = (id, check, timeoutMs = WAIT_LIMIT_MS) =>
        waitFor(
            async () => check(await orchestrator.getJob(id)),
            `job ${id}`,
            timeoutMs,
            () => orchestrator.getJob(id),
        );

    await ensureQueue(lab.client, {input: {lostWorkCheckInterval}});
    await lab.startWorkers();
    return lab;
}

async function waitFor(check, label, timeoutMs = WAIT_LIMIT_MS, describe = async () => undefined) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        // Asking about a job makes a worker read its history, so asking more often slows the tests down.
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(await describe(), null, 2)}`);
}

// A promise that a test resolves when it wants fake work to go on.
function gate() {
    let open;
    const opened = new Promise(resolve => (open = resolve));
    return {opened, open};
}

const workerStopped = () => ApplicationFailure.create({type: 'WorkerStopped', message: 'stopped'});
const driveMissing = () => ApplicationFailure.create({type: 'DriveMissing', message: 'not connected'});

module.exports = {driveMissing, gate, openLab, startLabServer, startServer, waitFor, workerStopped};
