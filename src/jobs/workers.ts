import type {Client} from '@temporalio/client';
import {LOST_CONTACT_AFTER_MS} from '../constants';
import {describeWorkflow, readPayload} from './lookup';
import type {WorkerInfo, WorkerReport, WorkerStatus} from './types';

export const PRESENCE_WORKFLOW = 'workerPresence';

// Every worker, by machine. One that crashed stays in the list as lost for about an hour.
export async function listWorkers(client: Client): Promise<Array<WorkerStatus>> {
    const ids: Array<string> = [];
    const query = `WorkflowType = '${PRESENCE_WORKFLOW}' AND ExecutionStatus = 'Running'`;
    for await (const {workflowId} of client.workflow.list({query})) ids.push(workflowId);
    const workers = await Promise.all(ids.map(id => readWorker(client, id)));
    return workers.filter(worker => worker !== undefined).sort((a, b) => a.machine.localeCompare(b.machine) || a.startedAt.localeCompare(b.startedAt));
}

async function readWorker(client: Client, id: string): Promise<WorkerStatus | undefined> {
    const workflow = await describeWorkflow(client, id);
    const info = workflow?.memo?.worker as WorkerInfo | undefined;
    if (!workflow || workflow.status.name !== 'RUNNING' || !info) return undefined;
    const activity = workflow.raw.pendingActivities?.[0];
    const report = readPayload<WorkerReport>(activity?.heartbeatDetails?.payloads);
    const lastSeen = activity?.lastHeartbeatTime?.seconds ? Number(activity.lastHeartbeatTime.seconds) * 1000 : workflow.startTime.getTime();
    // What a lost worker was doing is no longer true.
    const current: WorkerReport =
        Date.now() - lastSeen > LOST_CONTACT_AFTER_MS
            ? {state: 'lost-contact', waitingFor: null, running: []}
            : (report ?? {state: 'ready', waitingFor: null, running: []});
    return {...info, ...current, lastSeenAt: new Date(lastSeen).toISOString()};
}
