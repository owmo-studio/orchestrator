import {
    ActivityCancellationType,
    ActivityFailure,
    ApplicationFailure,
    CancellationScope,
    continueAsNew,
    getExternalWorkflowHandle,
    isCancellation,
    proxyActivities,
    setHandler,
    TimeoutFailure,
    type ActivityOptions,
} from '@temporalio/workflow';
import type * as activities from '../activities';
import {EXECUTE_TIMEOUT, HEARTBEAT_TIMEOUT, SCRIPT_TIMEOUT, TASK_QUEUE_SCRIPT, TASK_QUEUE_SETUP, WORKER_BUSY, WORKER_STOPPED} from '../constants';
import type {RenderFrame, ScriptExec, TaskOrigin} from '../interfaces';
import {releaseRequested, taskEnded, type TaskEnded} from '../jobs/messages';
import {getMachineFromIdentity} from '../common/identity';
import {getExecuteQueue, type JobFile, type TaskFailure, type TaskResult} from '../jobs/types';
import {isHistoryLong} from './history';

export type Work = {kind: 'setup'; params: {path: string; jobFile?: JobFile}} | {kind: 'script'; params: ScriptExec} | {kind: 'execute'; params: RenderFrame};

export interface TaskInput {
    jobId: string;
    jobName: string;
    id: string;
    start: number;
    // Workers take lower numbers first.
    priorityKey: number;
    work: Work;
    failures: number;
}

// Runs one task of a job until it works or fails once. Its job then decides when it runs again. It is separate from the
// job, so the job can start afresh while long tasks run.
export async function task(input: TaskInput): Promise<void> {
    const {jobId, jobName, id, start, priorityKey, failures} = input;
    const job = getExternalWorkflowHandle(jobId);
    // A job that is gone has nobody to tell.
    const end = (ending: TaskEnded) => CancellationScope.nonCancellable(() => job.signal(taskEnded, ending)).catch(() => {});

    let isReleased = false;
    const work = new CancellationScope();
    setHandler(releaseRequested, () => {
        isReleased = true;
        work.cancel();
    });
    try {
        await end(await work.run(runUntilEnd));
    } catch (err) {
        if (!isCancellation(err)) throw err;
        await end({id, start, outcome: isReleased ? 'released' : 'cancelled'});
        if (!isReleased) throw err;
    }

    async function runUntilEnd(): Promise<TaskEnded> {
        for (;;) {
            // Machines that hand a task back many times would otherwise fill its history.
            if (isHistoryLong()) await continueAsNew<typeof task>(input);
            try {
                return {id, start, outcome: 'finished', result: await run(input.work, priorityKey, {jobId, jobName, taskId: id, run: failures + 1})};
            } catch (err) {
                if (isCancellation(err)) throw err;
                const type = getFailureType(err);
                if (type !== WORKER_STOPPED && type !== WORKER_BUSY) return {id, start, outcome: 'failed', failure: describeFailure(err)};
            }
        }
    }
}

async function run(work: Work, priorityKey: number, origin: TaskOrigin): Promise<TaskResult> {
    const options: ActivityOptions = {
        startToCloseTimeout: SCRIPT_TIMEOUT,
        heartbeatTimeout: HEARTBEAT_TIMEOUT,
        // The job counts the failures and sets the waits, so that a waiting task holds no spot.
        retry: {maximumAttempts: 1},
        // The machine is busy until its work has really stopped.
        cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
        priority: {priorityKey},
    };
    let result: TaskResult;
    if (work.kind === 'setup') {
        const {makeOutputDirectory} = proxyActivities<typeof activities>({
            ...options,
            taskQueue: TASK_QUEUE_SETUP,
            startToCloseTimeout: '1 minute',
            heartbeatTimeout: undefined,
        });
        result = await makeOutputDirectory(work.params, origin);
    } else if (work.kind === 'script') {
        const {executeScript} = proxyActivities<typeof activities>({...options, taskQueue: TASK_QUEUE_SCRIPT});
        result = await executeScript(work.params, origin);
    } else {
        const {snapshotCanvasArchiveDownloads} = proxyActivities<typeof activities>({
            ...options,
            taskQueue: getExecuteQueue(work.params.tag),
            startToCloseTimeout: EXECUTE_TIMEOUT,
        });
        result = await snapshotCanvasArchiveDownloads(work.params, origin);
    }
    const {machine, startedAt, finishedAt} = result;
    return {machine, startedAt, finishedAt};
}

function getFailureType(err: unknown): string | null | undefined {
    return err instanceof ActivityFailure && err.cause instanceof ApplicationFailure ? err.cause.type : undefined;
}

function describeFailure(err: unknown): TaskFailure {
    const cause = err instanceof ActivityFailure ? err.cause : err;
    const identity = err instanceof ActivityFailure ? err.identity : undefined;
    let message = cause instanceof Error ? cause.message : String(cause);
    if (cause instanceof TimeoutFailure) {
        message = cause.timeoutType === 'HEARTBEAT' ? 'The machine running this crashed or lost contact' : 'This took longer than the longest time allowed';
    }
    return {message, machine: identity ? getMachineFromIdentity(identity) : null, failedAt: Date.now()};
}
