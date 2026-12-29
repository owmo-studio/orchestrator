import {WorkflowNotFoundError, type Client} from '@temporalio/client';
import {QUEUE_WORKFLOW_ID, TASK_QUEUE_CORE} from '../constants';
import {VERSION} from '../common/version';
import type {QueueInput} from '../workflows/queue';
import type {JobSummary} from './types';

export interface OpenJob {
    id: string;
    name: string;
    version: string;
}

export async function listOpenJobIds(client: Client): Promise<Array<string>> {
    const ids: Array<string> = [];
    for await (const {workflowId} of client.workflow.list({query: `WorkflowType = 'job' AND ExecutionStatus = 'Running'`})) ids.push(workflowId);
    return ids;
}

export async function isWorkflowOpen(client: Client, workflowId: string): Promise<boolean> {
    const {status} = (await describeWorkflow(client, workflowId)) ?? {};
    return status?.name === 'RUNNING';
}

export async function describeWorkflow(client: Client, workflowId: string) {
    try {
        return await client.workflow.getHandle(workflowId).describe();
    } catch (err) {
        if (err instanceof WorkflowNotFoundError) return undefined;
        throw err;
    }
}

// Reads plain data that Temporal returned in its own wrapping.
export function readPayload<T>(payloads: Array<{data?: Uint8Array | null}> | null | undefined): T | undefined {
    const data = payloads?.[0]?.data;
    // Empty when nothing was sent, such as by a script that only says it's still running.
    return data?.length ? (JSON.parse(Buffer.from(data).toString('utf-8')) as T) : undefined;
}

// Work in progress can't be carried over to different code, so it has to end before an upgrade.
export async function findJobsFromOtherVersions(client: Client): Promise<Array<OpenJob>> {
    const jobs = new Map<string, OpenJob>();
    for await (const {workflowId, type, memo} of client.workflow.list({query: `ExecutionStatus = 'Running'`})) {
        // Deleting the files of a job that ended is the same in every version, and can wait days for a drive.
        if (type === 'payloadRemoval') continue;
        if (workflowId === QUEUE_WORKFLOW_ID || memo?.worker || memo?.version === VERSION) continue;
        const id = typeof memo?.job === 'string' ? memo.job : workflowId;
        const summary = memo?.summary as JobSummary | undefined;
        // A job's own entry has its name, so it replaces one made from its tasks.
        if (jobs.has(id) && !summary) continue;
        jobs.set(id, {id, name: summary?.name ?? type, version: typeof memo?.version === 'string' ? memo.version : 'an earlier version'});
    }
    return [...jobs.values()];
}

// Starts the shared queue if it isn't running. Only a worker may replace the queue of another version.
export async function ensureQueue(
    client: Client,
    {replaceOtherVersion = false, input = {}}: {replaceOtherVersion?: boolean; input?: QueueInput} = {},
): Promise<void> {
    const existing = await describeWorkflow(client, QUEUE_WORKFLOW_ID);
    if (existing?.status.name === 'RUNNING' && existing.memo?.version !== VERSION) {
        const other = String(existing.memo?.version ?? 'another version');
        if (!replaceOtherVersion) throw new Error(`The workers run Orchestrator ${other}, but this is ${VERSION}. Use the same version everywhere`);
        await client.workflow.getHandle(QUEUE_WORKFLOW_ID).terminate(`Replaced by Orchestrator ${VERSION}`);
    }
    await client.workflow.start('queue', {
        workflowId: QUEUE_WORKFLOW_ID,
        taskQueue: TASK_QUEUE_CORE,
        args: [input],
        memo: {version: VERSION},
        workflowIdConflictPolicy: 'USE_EXISTING',
    });
}
