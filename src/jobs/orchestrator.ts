import {Client, Connection, ServiceError, WorkflowNotFoundError, WorkflowUpdateFailedError, type WorkflowExecutionInfo} from '@temporalio/client';
import {v4 as uuidv4} from 'uuid';
import {delay} from '../common/helpers';
import {getMachineFromIdentity} from '../common/identity';
import {VERSION} from '../common/version';
import {QUEUE_WORKFLOW_ID, TASK_QUEUE_CORE} from '../constants';
import type {JobInput} from '../workflows/job';
import {compareRunOrder} from './allocator';
import {flushSpots} from './flush';
import {checkJob} from './jobFile';
import {describeWorkflow, ensureQueue, isWorkflowOpen, readPayload} from './lookup';
import {getDetails, getSpots, getTasks, getTaskWorkflows, previewSkip, retryTasks, setPaused, setPriority, skipTasks, type JobSnapshot} from './messages';
import {packPayload, removePayloadFile, type PackOptions} from './payload';
import {JobPlan} from './plan';
import type {FlushResult, JobDefinition, JobDetails, JobSummary, JobTasks, Priority, Task, TaskFilter, TaskPage, WorkerStatus} from './types';
import {listWorkers} from './workers';

const WORKER_TIMEOUT_MS = 10_000;
const NO_WORKER = 'No worker answered. Start one, then try again';
const CHANGE_NOT_CONFIRMED = 'No worker answered, so this may still happen once one starts. Check the job before you try again';
const STARTED = 2;
const FAILED_PRECONDITION = 9;
const CHANGE_AGAIN_AFTER_MS = 100;

type Progress = Pick<Task, 'state' | 'machine' | 'startedAt' | 'waitingFor'>;

// Everything you can do with jobs. The terminal commands use only this, and a UI can too.
// Every answer is plain data from ./types.
export class Orchestrator {
    constructor(readonly client: Client) {}

    static async connect(address: string): Promise<Orchestrator> {
        // For a server given by name, gRPC also looks for settings in DNS. A .local name has none, and where the DNS server doesn't
        // answer, waiting for them would keep a command open for more than a minute after it's done.
        const channelArgs = {'grpc.service_config_disable_resolution': 1};
        const connection = await Connection.connect({address, channelArgs}).catch(err => {
            throw new Error(`Could not reach the Temporal server at ${address}`, {cause: err});
        });
        return new Orchestrator(new Client({connection}));
    }

    async close(): Promise<void> {
        await this.client.connection.close();
    }

    // Checks a job, packs the files it brings along, adds it to the queue and returns its ID. An InvalidJobError lists everything
    // that needs fixing, and a PackingError says why the files couldn't be packed.
    async submit(job: JobDefinition, id: string = uuidv4(), options: PackOptions = {}): Promise<string> {
        const checked = checkJob(job);
        await ensureQueue(this.client);
        const definition = await packPayload(checked, id, options);
        const input: JobInput = {definition, version: VERSION};
        try {
            options.signal?.throwIfAborted();
            await this.client.workflow.start('job', {
                workflowId: id,
                taskQueue: TASK_QUEUE_CORE,
                args: [input],
                memo: {version: VERSION, summary: summarizeNewJob(id, definition)},
                workflowIdReusePolicy: 'REJECT_DUPLICATE',
            });
        } catch (err) {
            // The server can have the job even if its answer got lost.
            const hasJob = await describeWorkflow(this.client, id).catch(() => true);
            if (!hasJob) await removePayloadFile(definition, id).catch(() => {});
            throw err;
        }
        return id;
    }

    // Open jobs in the order they run. Finished jobs follow, newest first, when asked for.
    async listJobs({finished = false}: {finished?: boolean} = {}): Promise<Array<JobSummary>> {
        const open: Array<JobSummary> = [];
        const closed: Array<JobSummary> = [];
        const status = finished ? `ExecutionStatus != 'ContinuedAsNew'` : `ExecutionStatus = 'Running'`;
        for await (const workflow of this.client.workflow.list({query: `WorkflowType = 'job' AND ${status}`})) {
            const summary = readSummary(workflow);
            // The list can be a moment behind, so a job that says it has finished counts as closed.
            if (summary) (summary.finishedAt ? closed : open).push(summary);
        }
        closed.sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''));
        return [...open.sort(compareRunOrder), ...(finished ? closed : [])];
    }

    // Finds a job by its ID, or by the start of it.
    async findJobId(idOrStart: string): Promise<string> {
        const jobs = await this.listJobs({finished: true});
        const matches = jobs.filter(({id}) => id === idOrStart || id.startsWith(idOrStart)).map(({id}) => id);
        if (matches.includes(idOrStart)) return idOrStart;
        if (matches.length === 1) return matches[0];
        throw new Error(matches.length === 0 ? `There is no job ${idOrStart}` : `${matches.length} jobs start with ${idOrStart}. Use more of the ID`);
    }

    // A job that ended can be described without a worker, though a cancelled or failed one then has only its summary and definition.
    async getJob(id: string): Promise<JobDetails> {
        const workflow = await this.#describe(id);
        const summary = readSummary(workflow);
        if (workflow.status.name === 'COMPLETED') return (await this.client.workflow.getHandle(id).result()) as JobDetails;
        const handle = this.client.workflow.getHandle(id);
        let snapshot: JobSnapshot;
        try {
            snapshot = await this.#ask(() => handle.query(getDetails));
        } catch (err) {
            if (workflow.status.name === 'RUNNING' || !summary) throw err;
            return {...summary, definition: await this.#readDefinition(id), sequences: [], failing: [], active: [], skipped: []};
        }
        const {details, taskWorkflows} = snapshot;
        if (workflow.status.name !== 'RUNNING') return {...details, ...summary, active: []};
        const progress = await this.#findRunning(taskWorkflows);
        const addProgress = (tasks: Array<Task>) => tasks.map(task => ({...task, ...progress.get(task.id)}));
        return {...details, failing: addProgress(details.failing), active: addProgress(details.active)};
    }

    // Tasks in the order they run. Needs a worker of the version that ran the job.
    async listTasks(id: string, filter: TaskFilter = {}): Promise<TaskPage> {
        const {status} = await this.#describe(id);
        const handle = this.client.workflow.getHandle(id);
        const progress =
            status.name === 'RUNNING' ? await this.#findRunning(await this.#ask(() => handle.query(getTaskWorkflows))) : new Map<string, Progress>();
        const page = await this.#ask(() => handle.query(getTasks, filter, [...progress.keys()]));
        return {...page, tasks: page.tasks.map(task => (task.state === 'running' ? {...task, ...progress.get(task.id)} : task))};
    }

    // Every worker with what it's doing, by machine.
    async listWorkers(): Promise<Array<WorkerStatus>> {
        return listWorkers(this.client);
    }

    // Runs failing tasks again now, and starts their waits over. Leave out the task IDs for all of them.
    async retry(id: string, taskIds?: Array<string>): Promise<Array<string>> {
        return this.#change(id, () => this.client.workflow.getHandle(id).executeUpdate(retryTasks, {args: [taskIds ?? null]}));
    }

    // The same for every job, such as after fixing something they all need. Answers with the jobs that had failing tasks.
    async retryAll(): Promise<Array<JobTasks>> {
        const jobs = (await this.listJobs()).filter(({failingTasks, status}) => failingTasks > 0 && status !== 'cancelling');
        return Promise.all(jobs.map(async ({id, name, priority}) => ({id, name, priority, tasks: (await this.retry(id)).length})));
    }

    // Everything that skipping these tasks would skip: the tasks themselves, and what needs them.
    async previewSkip(id: string, taskIds: Array<string>): Promise<TaskPage> {
        await this.#describe(id);
        return this.#ask(() => this.client.workflow.getHandle(id).query(previewSkip, taskIds));
    }

    // Accepts that failing tasks, and everything that needs them, have no output. This can't be undone.
    async skip(id: string, taskIds?: Array<string>): Promise<Array<string>> {
        return this.#change(id, () => this.client.workflow.getHandle(id).executeUpdate(skipTasks, {args: [taskIds ?? null]}));
    }

    // Stops a job for good, and keeps the files it finished.
    async cancel(id: string): Promise<void> {
        return this.#change(id, async () => {
            await this.client.workflow.getHandle(id).cancel();
        });
    }

    // Tasks that already have a spot in a pool finish.
    async pause(id: string): Promise<void> {
        return this.#change(id, () => this.client.workflow.getHandle(id).executeUpdate(setPaused, {args: [true]}));
    }

    async resume(id: string): Promise<void> {
        return this.#change(id, () => this.client.workflow.getHandle(id).executeUpdate(setPaused, {args: [false]}));
    }

    // Affects every task that has no spot in a pool yet.
    async setPriority(id: string, priority: Priority): Promise<void> {
        return this.#change(id, () => this.client.workflow.getHandle(id).executeUpdate(setPriority, {args: [priority]}));
    }

    // Takes back the spots of tasks that no worker has started, and gives them out again by priority. Running work carries on.
    async flush(): Promise<FlushResult> {
        if (!(await isWorkflowOpen(this.client, QUEUE_WORKFLOW_ID))) return {released: 0, given: []};
        const queue = this.client.workflow.getHandle(QUEUE_WORKFLOW_ID);
        const {released, given} = await flushSpots(this.client, () => this.#ask(() => queue.query(getSpots)));
        const jobs = (await this.listJobs()).filter(({id}) => given.has(id));
        return {released, given: jobs.map(({id, name, priority}) => ({id, name, priority, tasks: given.get(id)!}))};
    }

    async #describe(id: string) {
        const workflow = await describeWorkflow(this.client, id);
        if (!workflow || workflow.type !== 'job') throw new Error(`There is no job ${id}`);
        return workflow;
    }

    async #change<T>(id: string, operation: () => Promise<T>): Promise<T> {
        const deadline = Date.now() + WORKER_TIMEOUT_MS;
        for (;;) {
            const workflow = await this.#describe(id);
            if (workflow.status.name !== 'RUNNING') throw alreadyEnded(workflow);
            try {
                return await this.#ask(operation, CHANGE_NOT_CONFIRMED);
            } catch (err) {
                if (err instanceof WorkflowUpdateFailedError) throw new Error(err.cause?.message ?? err.message, {cause: err});
                // It ended just now.
                if (err instanceof WorkflowNotFoundError) throw alreadyEnded(await this.#describe(id), err);
                if (!isDropped(err) || Date.now() >= deadline) throw err;
                await delay(CHANGE_AGAIN_AFTER_MS);
            }
        }
    }

    // A question to a job waits for a worker, so give up after a while. The deadline also ends the question itself.
    // Left open, it would be asked again after the connection closes, and that crashes the process.
    async #ask<T>(operation: () => Promise<T>, noAnswer = NO_WORKER): Promise<T> {
        const deadline = Date.now() + WORKER_TIMEOUT_MS;
        try {
            return await this.client.withDeadline(deadline, operation);
        } catch (err) {
            // Temporal's client can give up a few milliseconds early.
            if (Date.now() >= deadline - 100) throw new Error(noAnswer, {cause: err});
            throw err;
        }
    }

    // Only the server knows which tasks a worker has picked up.
    async #findRunning(taskWorkflows: JobSnapshot['taskWorkflows']): Promise<Map<string, Progress>> {
        const entries = await Promise.all(
            Object.entries(taskWorkflows).map(async ([taskId, workflowId]) => [taskId, await this.#readProgress(workflowId)] as const),
        );
        return new Map(entries.filter((entry): entry is [string, Progress] => entry[1] !== undefined));
    }

    async #readProgress(workflowId: string): Promise<Progress | undefined> {
        const activity = (await describeWorkflow(this.client, workflowId))?.raw.pendingActivities?.[0];
        if (activity?.state !== STARTED) return undefined;
        const seconds = activity.lastStartedTime?.seconds;
        return {
            state: 'running',
            machine: activity.lastWorkerIdentity ? getMachineFromIdentity(activity.lastWorkerIdentity) : null,
            startedAt: seconds ? new Date(Number(seconds) * 1000).toISOString() : null,
            waitingFor: readPayload<{waitingFor?: string | null}>(activity.heartbeatDetails?.payloads)?.waitingFor ?? null,
        };
    }

    async #readDefinition(id: string): Promise<JobDefinition> {
        const {events} = await this.client.workflow.getHandle(id).fetchHistory();
        const input = readPayload<JobInput>(events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads);
        if (!input) throw new Error(`Could not read the definition of job ${id}`);
        return input.definition;
    }
}

// The server drops a change that arrives just as the job ends. It never took effect, so it's safe to ask again.
function isDropped(err: unknown): boolean {
    return err instanceof ServiceError && (err.cause as {code?: number} | undefined)?.code === FAILED_PRECONDITION;
}

function alreadyEnded(workflow: Pick<WorkflowExecutionInfo, 'status' | 'memo' | 'closeTime'>, cause?: unknown): Error {
    return new Error(`This job has already ended (${readSummary(workflow)?.status ?? workflow.status.name.toLowerCase()})`, {cause});
}

function readSummary({status, memo, closeTime}: Pick<WorkflowExecutionInfo, 'status' | 'memo' | 'closeTime'>): JobSummary | undefined {
    const summary = memo?.summary as JobSummary | undefined;
    if (!summary || status.name === 'RUNNING' || summary.finishedAt) return summary;
    // The job was ended from outside, so it couldn't write its last summary.
    return {...summary, status: status.name === 'CANCELLED' ? 'cancelled' : 'failed', finishedAt: closeTime?.toISOString() ?? null};
}

function summarizeNewJob(id: string, definition: JobDefinition): JobSummary {
    const plan = new JobPlan(definition);
    return {
        id,
        name: definition.name,
        status: 'waiting',
        paused: false,
        priority: definition.priority,
        tag: definition.tag,
        version: VERSION,
        outputPath: definition.outputPath,
        submittedAt: new Date().toISOString(),
        finishedAt: null,
        sequenceCount: definition.sequence ? plan.sequenceCount : 0,
        frames: plan.countFrames(),
        failingTasks: 0,
    };
}
