import {Client} from '@temporalio/client';
import {NativeConnection, Worker, WorkerOptions} from '@temporalio/worker';
import * as dotenv from 'dotenv';
import {parseArgs} from 'util';
import {executeScript, findClosedWorkflows, findOrphanedTasks, listOpenJobs, makeOutputDirectory, snapshotCanvasArchiveDownloads} from '../activities';
import {delay} from '../common/helpers';
import {createTerminalAutoClear, ignoreClosedTerminal, logProcessEvent} from '../common/logging';
import {getTemporalAddress} from '../common/temporalAddress';
import {VERSION} from '../common/version';
import {JOB_TASK_QUEUES, MAX_CACHED_WORKFLOWS, MAX_CORE_ACTIVITIES, MAX_WORKFLOW_TASKS, TASK_QUEUE_CORE} from '../constants';
import type {JobType} from '../interfaces';
import {ensureQueue, findJobsFromOtherVersions} from '../jobs/lookup';
import {keepAwake} from './keepAwake';
import {DEFAULT_PROFILE, loadProfile} from './profiles';
import {listRunningTasks, setServerCheck, stopRunningTasks} from './runningTasks';
import {handleStopSignals} from './shutdown';
import {WorkerRun} from './workerRun';

dotenv.config({quiet: true});

const JOB_ACTIVITIES: Record<JobType, object> = {
    capture: {snapshotCanvasArchiveDownloads},
    captureHeavy: {snapshotCanvasArchiveDownloads},
    script: {executeScript},
};

// A running task learns that it was cancelled when it sends a heartbeat, so this sets how long that takes.
const HEARTBEAT_OPTIONS = {
    maxHeartbeatThrottleInterval: '5s',
    defaultHeartbeatThrottleInterval: '2s',
} satisfies Partial<WorkerOptions>;

// Longer than any task can take, so stopping a worker lets its current work finish.
const SHUTDOWN_GRACE_TIME = '25 hours';
// How long running work gets to stop if a worker fails.
const FAILURE_STOP_TIMEOUT_MS = 20 * 1000;
const SERVER_CHECK_TIMEOUT_MS = 5000;

async function run() {
    ignoreClosedTerminal();
    const {values: args} = parseArgs({
        options: {
            profile: {type: 'string', default: DEFAULT_PROFILE},
        },
    });
    const profile = loadProfile(args.profile);
    const jobTypes = (Object.keys(JOB_ACTIVITIES) as Array<JobType>).filter(jobType => profile[jobType] > 0);

    logProcessEvent({event: 'worker.started', data: {args, profile}});
    console.log(`Worker profile "${args.profile}": ${jobTypes.map(jobType => `${jobType} ${profile[jobType]}`).join(', ')}`);
    const stopAutoClear = createTerminalAutoClear({workerLabel: `worker ${args.profile}`});

    const connection = await NativeConnection.connect({
        address: getTemporalAddress(),
    });

    setServerCheck(() => connection.withDeadline(Date.now() + SERVER_CHECK_TIMEOUT_MS, () => connection.workflowService.getSystemInfo({})));

    const client = new Client({connection});
    await refuseJobsFromOtherVersions(client);
    await ensureQueue(client, {replaceOtherVersion: true});

    const workers = [
        // Every worker moves jobs along and sets them up, so these never wait behind a capture or script.
        await Worker.create({
            connection,
            taskQueue: TASK_QUEUE_CORE,
            workflowsPath: require.resolve('../workflows'),
            activities: {findClosedWorkflows, findOrphanedTasks, listOpenJobs, makeOutputDirectory},
            maxConcurrentActivityTaskExecutions: MAX_CORE_ACTIVITIES,
            maxCachedWorkflows: MAX_CACHED_WORKFLOWS,
            maxConcurrentWorkflowTaskExecutions: MAX_WORKFLOW_TASKS,
            shutdownGraceTime: SHUTDOWN_GRACE_TIME,
        }),
    ];
    for (const jobType of jobTypes) {
        workers.push(
            await Worker.create({
                ...HEARTBEAT_OPTIONS,
                activities: JOB_ACTIVITIES[jobType],
                connection,
                taskQueue: JOB_TASK_QUEUES[jobType],
                maxConcurrentActivityTaskExecutions: profile[jobType],
                shutdownGraceTime: SHUTDOWN_GRACE_TIME,
            }),
        );
    }

    const run = await WorkerRun.start();
    keepAwake();

    const stopTakingWork = () => {
        stopAutoClear?.();
        for (const worker of workers) if (worker.getState() === 'RUNNING') worker.shutdown();
    };
    handleStopSignals({stopTakingWork});

    try {
        await Promise.all(workers.map(worker => worker.run()));
    } catch (err) {
        // Leave no Chrome or script behind when one of the workers fails.
        stopTakingWork();
        stopRunningTasks();
        const deadline = Date.now() + FAILURE_STOP_TIMEOUT_MS;
        while (listRunningTasks().length > 0 && Date.now() < deadline) await delay(100);
        if (listRunningTasks().length === 0) run.remove();
        throw err;
    }

    run.remove();
    await connection.close();
    logProcessEvent({event: 'worker.stopped'});
}

async function refuseJobsFromOtherVersions(client: Client) {
    const jobs = await findJobsFromOtherVersions(client);
    if (jobs.length === 0) return;
    const list = jobs.map(({id, name, version}) => `  ${name} (${id}), from ${version}`).join('\n');
    throw new Error(
        `This is Orchestrator ${VERSION}, and these jobs from another version are still open:\n${list}\nFinish or cancel them with that version first`,
    );
}

run().catch(err => {
    logProcessEvent({event: 'worker.crashed', data: {error: err instanceof Error ? {name: err.name, message: err.message, stack: err.stack} : {error: err}}});
    console.error(err);
    process.exit(1);
});
