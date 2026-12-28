import {
    ApplicationFailure,
    CancellationScope,
    CancelledFailure,
    condition,
    continueAsNew,
    getExternalWorkflowHandle,
    log,
    ParentClosePolicy,
    setHandler,
    sleep,
    startChild,
    upsertMemo,
    workflowInfo,
} from '@temporalio/workflow';
import {getPayloadPath} from '../common/payloads';
import {DEFAULT_RENDER_DURATION_MS, PAYLOAD_REMOVAL_TIMEOUT, QUEUE_WORKFLOW_ID} from '../constants';
import {perPool} from '../jobs/allocator';
import {
    getDetails,
    getTasks,
    getTaskWorkflows,
    jobClosed,
    jobReported,
    previewSkip,
    reportRequested,
    retryTasks,
    setPaused,
    setPriority,
    skipTasks,
    spotGranted,
    taskEnded,
    tasksLost,
    type SpotGrant,
    type TaskEnded,
} from '../jobs/messages';
import {JobPlan, type PlanState, type ReadyTask} from '../jobs/plan';
import {JOB_FILE_FORMAT} from '../jobs/types';
import type {ScriptVariables} from '../interfaces';
import type {JobDefinition, JobDetails, JobStatus, JobSummary, Pool, Priority, TaskFailure} from '../jobs/types';
import {isHistoryLong} from './history';
import {payloadRemoval} from './payloadRemoval';
import {task, type Work} from './task';

export interface JobInput {
    definition: JobDefinition;
    // The Orchestrator version that submitted the job.
    version: string;
    // Set when a job continues in a new run, which Temporal needs now and then to keep its history short.
    carried?: {
        plan: PlanState;
        priority: Priority;
        paused: boolean;
        submittedAt: string;
        queueStartedAt: number;
        received: Record<Pool, number>;
    };
}

const PRIORITY_KEYS: Record<Priority, number> = {urgent: 1, high: 2, normal: 3, low: 5};
const QUEUE_RETRY_DELAY = '5 seconds';

// One job. It asks the queue for spots, and starts a task workflow for each one it gets.
export async function job({definition, version, carried}: JobInput): Promise<JobDetails> {
    const {workflowId} = workflowInfo();
    const plan = new JobPlan(definition, carried?.plan);
    const submittedAt = carried?.submittedAt ?? workflowInfo().startTime.toISOString();
    const queue = getExternalWorkflowHandle(QUEUE_WORKFLOW_ID);
    let priority = carried?.priority ?? definition.priority;
    let paused = carried?.paused ?? false;
    let queueStartedAt = carried?.queueStartedAt ?? 0;
    let received = carried?.received ?? perPool(() => 0);
    let ending: 'done' | 'cancelled' | 'failed' | undefined;
    let isEnded = false;
    let crash: unknown;
    // Task workflows that the server hasn't confirmed yet.
    const starting = new Set<string>();
    const cancelled = new Set<string>();
    let changed = true;
    let publishedSummary = '';

    const taskWorkflowId = ({id, start}: {id: string; start: number}) => `${workflowId}/${id}${start > 1 ? `/${start}` : ''}`;
    const isHeld = ({id, start}: {id: string; start: number}) => plan.listHeld().some(held => held.id === id && held.start === start);

    function getStatus(): JobStatus {
        if (ending) return isEnded || ending !== 'cancelled' ? ending : 'cancelling';
        if (plan.countFailing() > 0) return 'needs-attention';
        if (paused) return 'paused';
        // Once every task has ended, the job only has to close.
        return plan.isFinished || plan.listHeld().length > 0 ? 'running' : 'waiting';
    }

    let finishedAt: string | null = null;
    function summarize(): JobSummary {
        return {
            id: workflowId,
            name: definition.name,
            status: getStatus(),
            paused,
            priority,
            tag: definition.tag,
            version,
            outputPath: definition.outputPath,
            submittedAt,
            finishedAt,
            sequenceCount: definition.sequence ? plan.sequenceCount : 0,
            frames: plan.countFrames(),
            failingTasks: plan.countFailing(),
        };
    }

    function describe(): JobDetails {
        return {
            ...summarize(),
            definition,
            sequences: plan.listSequences(),
            failing: plan.listFailing(),
            active: plan.listActive(),
            skipped: plan.listTasks({states: ['skipped']}).tasks,
        };
    }

    // The memo can be listed without a worker, and stays readable after the job ends.
    function publishSummary() {
        const summary = summarize();
        const text = JSON.stringify(summary);
        if (text === publishedSummary) return;
        publishedSummary = text;
        upsertMemo({summary});
    }

    // An ordinary error in a workflow makes Temporal try again forever, so end the job with it instead.
    function guard<Args extends Array<unknown>>(handler: (...args: Args) => void) {
        return (...args: Args) => {
            try {
                handler(...args);
            } catch (err) {
                crash ??= err;
            }
            changed = true;
        };
    }

    async function startTask(ready: ReadyTask) {
        const id = taskWorkflowId(ready);
        starting.add(id);
        try {
            await startChild(task, {
                workflowId: id,
                args: [
                    {
                        jobId: workflowId,
                        jobName: definition.name,
                        id: ready.id,
                        start: ready.start,
                        failures: ready.failures,
                        priorityKey: PRIORITY_KEYS[priority],
                        work: describeWork(definition, {id: workflowId, submittedAt}, ready),
                    },
                ],
                parentClosePolicy: ParentClosePolicy.ABANDON,
                memo: {job: workflowId, version},
            });
        } catch (err) {
            crash ??= err;
        } finally {
            starting.delete(id);
            changed = true;
        }
    }

    // Each keeps its spot until its work has really stopped.
    function cancelTasks() {
        for (const held of plan.listHeld()) {
            const id = taskWorkflowId(held);
            if (!(ending || held.isSkipping) || starting.has(id) || cancelled.has(id)) continue;
            cancelled.add(id);
            void getExternalWorkflowHandle(id)
                .cancel()
                .catch(() => {});
        }
    }

    async function reportToQueue() {
        const held = perPool((): Array<string> => []);
        for (const task of plan.listHeld()) held[task.pool].push(taskWorkflowId(task));
        const waiting = perPool(pool => (paused || ending ? 0 : plan.countReady(pool)));
        try {
            await queue.signal(jobReported, {id: workflowId, priority, submittedAt, waiting, held, starting: [...starting], queueStartedAt, received});
        } catch (err) {
            log.warn('The queue is not running. A worker starts it again', {error: String(err)});
            await sleep(QUEUE_RETRY_DELAY);
            changed = true;
        }
    }

    function changeTasks(change: (ids: Array<string>) => void) {
        return (ids: Array<string> | null) => {
            const chosen = ids ? [...new Set(ids)] : plan.listFailing().map(({id}) => id);
            try {
                if (ending) throw new Error(`This job has already ended (${ending})`);
                change(chosen);
            } catch (err) {
                throw ApplicationFailure.nonRetryable((err as Error).message);
            }
            changed = true;
            return chosen;
        };
    }

    const listTaskWorkflows = () => Object.fromEntries(plan.listHeld().map(held => [held.id, taskWorkflowId(held)]));
    setHandler(getDetails, () => ({details: describe(), taskWorkflows: listTaskWorkflows()}));
    setHandler(getTasks, (filter, runningIds) => plan.listTasks(filter, runningIds));
    setHandler(previewSkip, ids => plan.previewSkip(ids));
    setHandler(getTaskWorkflows, listTaskWorkflows);
    setHandler(
        retryTasks,
        changeTasks(ids => plan.retry(ids)),
    );
    setHandler(
        skipTasks,
        changeTasks(ids => plan.skip(ids)),
    );
    setHandler(setPaused, value => {
        paused = value;
        changed = true;
    });
    setHandler(setPriority, value => {
        priority = value;
        changed = true;
    });
    setHandler(reportRequested, () => {
        changed = true;
    });
    setHandler(
        spotGranted,
        guard((grant: SpotGrant) => {
            if (grant.queueStartedAt < queueStartedAt) return;
            if (grant.queueStartedAt > queueStartedAt) {
                queueStartedAt = grant.queueStartedAt;
                received = perPool(() => 0);
            }
            received[grant.pool]++;
            // The next report gives back a spot that isn't used.
            const ready = paused || ending ? undefined : plan.take(grant.pool);
            // A cancel that arrives while a task starts must not hide whether it did. It is cancelled right after.
            if (ready) void CancellationScope.nonCancellable(() => startTask(ready));
        }),
    );
    setHandler(
        taskEnded,
        guard((end: TaskEnded) => {
            if (!isHeld(end)) return;
            if (end.outcome === 'finished') plan.finish(end.id, end.result);
            else if (end.outcome === 'failed') plan.fail(end.id, end.failure);
            else if (ending || end.outcome === 'released') plan.release(end.id);
            else plan.fail(end.id, endedOutside('cancelled'));
        }),
    );
    setHandler(
        tasksLost,
        guard((ids: Array<string>) => {
            for (const held of plan.listHeld()) {
                if (ids.includes(taskWorkflowId(held))) plan.fail(held.id, endedOutside('ended'));
            }
        }),
    );

    CancellationScope.current().cancelRequested.catch(() => {
        ending ??= 'cancelled';
        changed = true;
    });

    return CancellationScope.nonCancellable(async () => {
        for (;;) {
            const {nextRetryAt} = plan;
            if (nextRetryAt === undefined) await condition(() => changed);
            else await condition(() => changed, Math.max(nextRetryAt - Date.now(), 1));
            changed = false;
            plan.endWaits(Date.now());
            if (crash) ending = 'failed';
            else if (plan.isFinished) ending ??= 'done';
            if (ending && plan.listHeld().length === 0 && starting.size === 0) break;
            cancelTasks();
            publishSummary();
            await reportToQueue();
            if (isHistoryLong() && !ending) {
                await condition(() => starting.size === 0);
                if (!ending && !crash) {
                    await continueAsNew<typeof job>({
                        definition,
                        version,
                        carried: {plan: plan.state, priority, paused, submittedAt, queueStartedAt, received},
                    });
                }
            }
        }

        // No task is left that could need the files.
        if (!('url' in definition.renderer)) {
            await startChild(payloadRemoval, {
                workflowId: `${workflowId}/payload`,
                args: [getPayloadPath(definition.outputPath, workflowId)],
                workflowExecutionTimeout: PAYLOAD_REMOVAL_TIMEOUT,
                parentClosePolicy: ParentClosePolicy.ABANDON,
                memo: {job: workflowId, version},
            }).catch(err => log.warn("The job's files were left behind", {error: String(err)}));
        }
        isEnded = true;
        finishedAt = new Date().toISOString();
        publishSummary();
        await queue.signal(jobClosed, workflowId).catch(() => {});
        if (ending === 'cancelled') throw new CancelledFailure('The job was cancelled');
        if (ending === 'failed') throw ApplicationFailure.nonRetryable(`The job stopped because of an error in the Orchestrator: ${String(crash)}`);
        return describe();
    });
}

function endedOutside(how: string): TaskFailure {
    return {message: `This task was ${how} outside the Orchestrator`, machine: null, failedAt: Date.now()};
}

// What a script runs for.
function describeScope({EVENT, SEED, FRAME}: ScriptVariables): string {
    return EVENT === 'frame' && FRAME ? `${SEED} frame ${FRAME}` : SEED;
}

function describeWork(
    definition: JobDefinition,
    job: {id: string; submittedAt: string},
    {kind, directory, script, variables, seed, frame, isJobTask}: ReadyTask,
): Work {
    if (kind === 'setup') return {kind, params: {path: directory, ...(isJobTask && {jobFile: {format: JOB_FILE_FORMAT, ...job, ...definition}})}};
    if (kind === 'script') {
        const {path: name, args = []} = script!;
        const text = definition.scripts!.files![name];
        return {kind, params: {label: describeScope(variables!), name, text, args, variables: variables!, execPath: directory}};
    }
    const {tag, width, height, frameTimeLimitMinutes, renderer, sequence} = definition;
    return {
        kind,
        params: {
            uuid: job.id,
            tag,
            seed: seed!,
            ...('url' in renderer ? {url: renderer.url} : {url: renderer.page, payloadPath: getPayloadPath(definition.outputPath, job.id)}),
            width,
            height,
            devicePixelRatio: renderer.devicePixelRatio,
            outputRootPath: directory,
            timeout: frameTimeLimitMinutes ? frameTimeLimitMinutes * 60 * 1000 : DEFAULT_RENDER_DURATION_MS[tag],
            frame: sequence ? {fps: sequence.fps, index: frame!, padding: sequence.padding, isPadded: true} : {fps: 1, index: 0, padding: 0, isPadded: false},
        },
    };
}
