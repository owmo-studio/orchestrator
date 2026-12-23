import type {Client} from '@temporalio/client';
import {LOST_CONTACT_AFTER_MS} from '../constants';
import type {JobType} from '../interfaces';
import {listScripts} from './jobFile';
import {describeWorkflow, readPayload} from './lookup';
import type {JobDefinition, WorkerInfo, WorkerReport, WorkerStatus} from './types';

export const PRESENCE_WORKFLOW = 'workerPresence';

// Every worker, by machine. One that crashed stays in the list as lost for about an hour.
export async function listWorkers(client: Client): Promise<Array<WorkerStatus>> {
    const ids: Array<string> = [];
    const query = `WorkflowType = '${PRESENCE_WORKFLOW}' AND ExecutionStatus = 'Running'`;
    for await (const {workflowId} of client.workflow.list({query})) ids.push(workflowId);
    const workers = await Promise.all(ids.map(id => readWorker(client, id)));
    return workers.filter(worker => worker !== undefined).sort((a, b) => a.machine.localeCompare(b.machine) || a.startedAt.localeCompare(b.startedAt));
}

// The types of work that a job needs and none of these workers takes.
export function findMissingJobTypes({captureType, scripts, sequence}: JobDefinition, workers: Array<WorkerStatus>): Array<JobType> {
    // Stills have no sequences, so scripts for those don't run.
    const hasScripts = listScripts({...scripts, ...(!sequence && {sequence: undefined})}).length > 0;
    const needed: Array<JobType> = [captureType, ...(hasScripts ? ['script' as const] : [])];
    const available = workers.filter(({state}) => state === 'ready' || state === 'waiting-for-drive');
    return needed.filter(jobType => !available.some(({limits}) => limits[jobType] > 0));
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
