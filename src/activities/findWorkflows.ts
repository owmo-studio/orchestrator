import {Context} from '@temporalio/activity';
import {isWorkflowOpen, listOpenJobIds} from '../jobs/lookup';

const CHECKS_AT_ONCE = 10;

// Used by the queue to find the jobs that were already running when it started.
export async function listOpenJobs(): Promise<Array<string>> {
    return listOpenJobIds(Context.current().client);
}

// Used by the queue to find jobs and tasks that were ended without telling it.
export async function findClosedWorkflows(ids: Array<string>): Promise<Array<string>> {
    const {client} = Context.current();
    const closed: Array<string> = [];
    for (let i = 0; i < ids.length; i += CHECKS_AT_ONCE) {
        const batch = ids.slice(i, i + CHECKS_AT_ONCE);
        const open = await Promise.all(batch.map(id => isWorkflowOpen(client, id)));
        closed.push(...batch.filter((_, j) => !open[j]));
    }
    return closed;
}

// Used by the queue to find tasks that are still running although their job has ended.
export async function findOrphanedTasks(): Promise<Array<string>> {
    const {client} = Context.current();
    const tasks: Array<{id: string; job: string}> = [];
    for await (const {workflowId, memo} of client.workflow.list({query: `WorkflowType = 'task' AND ExecutionStatus = 'Running'`})) {
        if (typeof memo?.job === 'string') tasks.push({id: workflowId, job: memo.job});
    }
    const closedJobs = new Set(await findClosedWorkflows([...new Set(tasks.map(({job}) => job))]));
    return tasks.filter(({job}) => closedJobs.has(job)).map(({id}) => id);
}
