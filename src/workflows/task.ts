import {
    ActivityCancellationType,
    ActivityFailure,
    ApplicationFailure,
    CancellationScope,
    getExternalWorkflowHandle,
    isCancellation,
    proxyActivities,
    sleep,
    TimeoutFailure,
    type ActivityOptions,
} from '@temporalio/workflow';
import type * as activities from '../activities';
import {HEARTBEAT_TIMEOUT, JOB_TASK_QUEUES, MAX_RUNS, RETRY_DELAY, UNCOUNTED_FAILURES} from '../constants';
import type {RenderFrame, ScriptExec} from '../interfaces';
import {taskEnded, taskFailed, type TaskEnded} from '../jobs/messages';
import {getMachineFromIdentity} from '../common/identity';
import type {JobFile, TaskFailure, TaskResult} from '../jobs/types';

export type Work = {kind: 'setup'; params: {path: string; jobFile?: JobFile}} | {kind: 'script'; params: ScriptExec} | {kind: 'capture'; params: RenderFrame};

export interface TaskInput {
    jobId: string;
    id: string;
    start: number;
    // Workers take lower numbers first.
    priorityKey: number;
    work: Work;
}

// Runs one task of a job. It is separate from the job, so the job can start afresh while long tasks run.
export async function task({jobId, id, start, priorityKey, work}: TaskInput): Promise<void> {
    const job = getExternalWorkflowHandle(jobId);
    // A job that is gone has nobody to tell.
    const end = (ending: TaskEnded) => CancellationScope.nonCancellable(() => job.signal(taskEnded, ending)).catch(() => {});

    let runs = 0;
    for (;;) {
        try {
            const result = await run(work, priorityKey);
            await end({id, start, runs: runs + 1, outcome: 'finished', result});
            return;
        } catch (err) {
            if (isCancellation(err)) {
                await end({id, start, runs, outcome: 'cancelled'});
                throw err;
            }
            if (isUncounted(err)) continue;
            runs++;
            const failure = describeFailure(err);
            if (runs >= MAX_RUNS) {
                await end({id, start, runs, outcome: 'suspended', failure});
                return;
            }
            await job.signal(taskFailed, {id, start, runs, failure}).catch(() => {});
        }
        try {
            await sleep(RETRY_DELAY);
        } catch (err) {
            await end({id, start, runs, outcome: 'cancelled'});
            throw err;
        }
    }
}

async function run(work: Work, priorityKey: number): Promise<TaskResult> {
    const options: ActivityOptions = {
        startToCloseTimeout: '24 hours',
        heartbeatTimeout: HEARTBEAT_TIMEOUT,
        // This workflow counts the runs itself, because stopping a worker doesn't use one up.
        retry: {maximumAttempts: 1},
        // The machine is busy until its work has really stopped.
        cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
        priority: {priorityKey},
    };
    let result: TaskResult;
    if (work.kind === 'setup') {
        const {makeOutputDirectory} = proxyActivities<typeof activities>({...options, startToCloseTimeout: '1 minute', heartbeatTimeout: undefined});
        result = await makeOutputDirectory(work.params);
    } else if (work.kind === 'script') {
        const {executeScript} = proxyActivities<typeof activities>({...options, taskQueue: JOB_TASK_QUEUES.script});
        result = await executeScript(work.params);
    } else {
        const {snapshotCanvasArchiveDownloads} = proxyActivities<typeof activities>({...options, taskQueue: JOB_TASK_QUEUES[work.params.captureType]});
        result = await snapshotCanvasArchiveDownloads(work.params);
    }
    const {machine, startedAt, finishedAt} = result;
    return {machine, startedAt, finishedAt};
}

function isUncounted(err: unknown): boolean {
    return err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && UNCOUNTED_FAILURES.includes(err.cause.type ?? '');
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
