import './threads';
import {Client} from '@temporalio/client';
import {NativeConnection, Worker, WorkerOptions} from '@temporalio/worker';
import * as dotenv from 'dotenv';
import {parseArgs} from 'util';
import {Chrome} from '../capture/chrome';
import {executeScript, findClosedWorkflows, findOrphanedTasks, listOpenJobs, makeOutputDirectory, snapshotCanvasArchiveDownloads} from '../activities';
import {getEnvironment} from '../common/environment';
import {delay} from '../common/helpers';
import {ignoreClosedTerminal, logProcessEvent, setTerminalTitle} from '../common/logging';
import {getOutputRoot} from '../common/outputRoot';
import {findTemporalAddress, getTemporalAddress} from '../common/temporalAddress';
import {
    MAX_CACHED_WORKFLOWS,
    MAX_CORE_ACTIVITIES,
    MAX_SETUP_ACTIVITIES,
    MAX_WORKFLOW_TASKS,
    SHUTDOWN_GRACE_TIME,
    TASK_QUEUE_CORE,
    TASK_QUEUE_SCRIPT,
    TASK_QUEUE_SETUP,
} from '../constants';
import {ensureQueue} from '../jobs/lookup';
import {getExecuteQueue, type WorkerReport} from '../jobs/types';
import {DriveWatch} from './driveWatch';
import {keepAwake} from './keepAwake';
import {installLogger} from './logger';
import {forgetCrashedWorkers, startPresence} from './presence';
import {DEFAULT_PROFILE, loadProfile} from './profiles';
import {listRunningTasks, setServer, stopRunningTasks} from './runningTasks';
import {createServer, hasWaitingTasks} from './server';
import {SharedSlot} from './sharedSlot';
import {handleEarlyStopSignals, handleStopSignals, leave} from './shutdown';
import {createTuner} from './slots';
import {checkChrome, checkOutputRoot, checkScriptTools, checkVersions} from './startupChecks';
import {describeWorker, getWorkerTitle, readCodeState} from './summary';
import {WorkerRun} from './workerRun';

dotenv.config({quiet: true});

// A running task learns that it was cancelled when it sends a heartbeat, so this sets how long that takes.
const HEARTBEAT_OPTIONS = {
    maxHeartbeatThrottleInterval: '5s',
    defaultHeartbeatThrottleInterval: '2s',
} satisfies Partial<WorkerOptions>;

// How long running work gets to stop if a worker fails.
const FAILURE_STOP_TIMEOUT_MS = 20 * 1000;

async function run(): Promise<void> {
    ignoreClosedTerminal();
    installLogger();
    const {values: args} = parseArgs({
        options: {
            profile: {type: 'string', default: DEFAULT_PROFILE},
        },
    });
    const profile = loadProfile(args.profile);

    const environment = getEnvironment();
    const outputRoot = getOutputRoot();

    logProcessEvent({event: 'worker.started', data: {args, environment, profile}});
    const title = getWorkerTitle(environment, args.profile);
    const summary = describeWorker({title, environment, profile, server: findTemporalAddress(), outputRoot, code: await readCodeState()});
    setTerminalTitle(title);
    console.log(`${summary}\n`);

    // Also clears up after a worker that crashed on this machine.
    const run = await WorkerRun.start();
    const earlyStop = handleEarlyStopSignals(async () => {
        await Chrome.closeAll();
        run.remove();
    });
    const connecting = connect();
    const problems = await Promise.all([
        checkOutputRoot(outputRoot),
        profile.execute.length > 0 ? checkChrome() : [],
        profile.script > 0 ? checkScriptTools() : [],
        connecting.then(
            ({client}) => forgetCrashedWorkers(client).then(() => checkVersions(client)),
            (err: Error) => [err.message],
        ),
    ]).then(results => results.flat());
    // The process is about to end, and the checks failed only because their Chrome was closed.
    if (earlyStop.isStopping()) return new Promise(() => {});
    if (problems.length > 0) {
        run.remove();
        throw new NotReadyError(`This machine isn't ready, so the worker takes no work:\n${problems.map(problem => `  - ${problem}`).join('\n')}`);
    }

    const {client, connection} = await connecting;
    setServer(createServer(client, connection));
    await ensureQueue(client, {replaceOtherVersion: true});
    const drives = DriveWatch.current;
    await drives.start(outputRoot!);

    const workers = [
        // Every worker moves jobs along, so this never waits for a drive or behind an execute task or script.
        await Worker.create({
            connection,
            taskQueue: TASK_QUEUE_CORE,
            workflowsPath: require.resolve('../workflows'),
            activities: {findClosedWorkflows, findOrphanedTasks, listOpenJobs},
            maxConcurrentActivityTaskExecutions: MAX_CORE_ACTIVITIES,
            maxCachedWorkflows: MAX_CACHED_WORKFLOWS,
            maxConcurrentWorkflowTaskExecutions: MAX_WORKFLOW_TASKS,
            shutdownGraceTime: SHUTDOWN_GRACE_TIME,
        }),
        await Worker.create({
            connection,
            taskQueue: TASK_QUEUE_SETUP,
            activities: {makeOutputDirectory},
            tuner: createTuner(MAX_SETUP_ACTIVITIES, drives),
            shutdownGraceTime: SHUTDOWN_GRACE_TIME,
        }),
    ];
    const taskOptions = {...HEARTBEAT_OPTIONS, connection, shutdownGraceTime: SHUTDOWN_GRACE_TIME} satisfies Partial<WorkerOptions>;
    const slot = new SharedSlot(profile.execute.map(getExecuteQueue), queue => hasWaitingTasks(client, connection, queue));
    for (const taskQueue of slot.queues) {
        const activities = {
            snapshotCanvasArchiveDownloads: (...args: Parameters<typeof snapshotCanvasArchiveDownloads>) =>
                slot.run(taskQueue, () => snapshotCanvasArchiveDownloads(...args)),
        };
        workers.push(await Worker.create({...taskOptions, activities, taskQueue, tuner: createTuner(1, drives, slot.getGate(taskQueue))}));
    }
    if (profile.script > 0) {
        workers.push(
            await Worker.create({
                ...taskOptions,
                activities: {executeScript},
                taskQueue: TASK_QUEUE_SCRIPT,
                tuner: createTuner(profile.script, drives),
            }),
        );
    }

    keepAwake();

    let isStopping = false;
    const getReport = (): WorkerReport => ({
        state: isStopping ? 'stopping' : drives.missing ? 'waiting-for-drive' : 'ready',
        waitingFor: drives.missing ?? null,
        running: listRunningTasks().map(({workflowId, label, waitingFor}) => {
            const separator = workflowId.lastIndexOf('/');
            return {jobId: workflowId.slice(0, separator), taskId: workflowId.slice(separator + 1), label, waitingFor};
        }),
    });
    const stopPresence = await startPresence({client, connection, profile: args.profile, limits: profile, getReport});

    const stopTakingWork = () => {
        isStopping = true;
        for (const worker of workers) if (worker.getState() === 'RUNNING') worker.shutdown();
    };
    handleStopSignals({stopTakingWork});
    earlyStop.remove();

    try {
        const running = Promise.all(workers.map(worker => worker.run()));
        slot.start();
        console.log('Ready for work.');
        await running;
    } catch (err) {
        // Leave no Chrome or script behind when one of the workers fails.
        stopTakingWork();
        stopRunningTasks();
        const deadline = Date.now() + FAILURE_STOP_TIMEOUT_MS;
        while (listRunningTasks().length > 0 && Date.now() < deadline) await delay(100);
        if (listRunningTasks().length === 0) run.remove();
        throw err;
    }

    drives.stop();
    await stopPresence();
    run.remove();
    await connection.close();
    logProcessEvent({event: 'worker.stopped'});
}

async function connect() {
    const address = getTemporalAddress();
    const connection = await NativeConnection.connect({address}).catch(err => {
        throw new Error(`The Temporal server at ${address} can't be reached`, {cause: err});
    });
    return {connection, client: new Client({connection})};
}

class NotReadyError extends Error {}

run().then(
    () => leave(0),
    err => {
        logProcessEvent({
            event: 'worker.crashed',
            data: {error: err instanceof Error ? {name: err.name, message: err.message, stack: err.stack} : {error: err}},
        });
        console.error(err instanceof NotReadyError ? err.message : err);
        return leave(1);
    },
);
