import {NativeConnection, Worker, WorkerOptions} from '@temporalio/worker';
import * as dotenv from 'dotenv';
import {parseArgs} from 'util';
import {executeScript, getArrayOfHashes, makeFsDirectory, snapshotCanvasArchiveDownloads} from '../activities';
import {delay} from '../common/helpers';
import {createTerminalAutoClear, logProcessEvent} from '../common/logging';
import {DEV_TEMPORAL_ADDRESS, JOB_TASK_QUEUES, MAX_CORE_ACTIVITIES, TASK_QUEUE_CORE} from '../constants';
import type {JobType} from '../interfaces';
import {BrowserManager, BrowserManagerInitParams} from '../managers/browser.manager';
import {DEFAULT_PROFILE, loadProfile} from './profiles';

dotenv.config({quiet: true});

const CAPTURE_OPTIONS = {
    activities: {snapshotCanvasArchiveDownloads},
    maxHeartbeatThrottleInterval: '5s',
    defaultHeartbeatThrottleInterval: '2s',
} satisfies Partial<WorkerOptions>;

const JOB_OPTIONS: Record<JobType, Partial<WorkerOptions>> = {
    capture: CAPTURE_OPTIONS,
    captureHeavy: CAPTURE_OPTIONS,
    script: {activities: {executeScript}},
};

async function run() {
    const {values: args} = parseArgs({
        options: {
            profile: {type: 'string', default: DEFAULT_PROFILE},
            relaunch: {type: 'string'},
        },
    });
    const profile = loadProfile(args.profile);
    const jobTypes = (Object.keys(JOB_OPTIONS) as Array<JobType>).filter(jobType => profile[jobType] > 0);
    const usesBrowser = profile.capture + profile.captureHeavy > 0;

    logProcessEvent({event: 'worker.started', data: {args, profile}});
    console.log(`Worker profile "${args.profile}": ${jobTypes.map(jobType => `${jobType} ${profile[jobType]}`).join(', ')}`);
    const stopAutoClear = createTerminalAutoClear({workerLabel: `worker ${args.profile}`});

    const connection = await NativeConnection.connect({
        address: process.env.NODE_ENV === 'production' ? process.env.TEMPORAL_ADDRESS : DEV_TEMPORAL_ADDRESS,
    });

    const workers = [
        // Every worker moves jobs along and sets them up, so these never wait behind a capture or script.
        await Worker.create({
            connection,
            taskQueue: TASK_QUEUE_CORE,
            workflowsPath: require.resolve('../workflows'),
            activities: {getArrayOfHashes, makeFsDirectory},
            maxConcurrentActivityTaskExecutions: MAX_CORE_ACTIVITIES,
        }),
    ];
    for (const jobType of jobTypes) {
        workers.push(
            await Worker.create({
                ...JOB_OPTIONS[jobType],
                connection,
                taskQueue: JOB_TASK_QUEUES[jobType],
                maxConcurrentActivityTaskExecutions: profile[jobType],
            }),
        );
    }

    if (usesBrowser) {
        const params: BrowserManagerInitParams = {};
        if (args.relaunch !== undefined) {
            if (/^[1-9]\d*$/.test(args.relaunch)) params.relaunchThreshold = Number(args.relaunch);
            else console.warn(`relaunch args "${args.relaunch}" is not a valid integer`);
        }
        await BrowserManager.init(params);
    }

    let shuttingDown = false;
    const shutdown = async (signal: NodeJS.Signals) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`Received ${signal}. Initiating graceful shutdown...`);
        logProcessEvent({event: 'worker.shutdown_requested', data: {signal}});
        stopAutoClear?.();
        if (usesBrowser) await BrowserManager.shutdown();
        await delay(1000);
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    await Promise.all(workers.map(worker => worker.run()));
}

run().catch(err => {
    logProcessEvent({event: 'worker.crashed', data: {error: err instanceof Error ? {name: err.name, message: err.message, stack: err.stack} : {error: err}}});
    console.error(err);
    process.exit(1);
});
