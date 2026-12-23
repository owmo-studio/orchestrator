import type {Info} from '@temporalio/activity';
import {isGrpcServiceError, WorkflowNotFoundError, type Client} from '@temporalio/client';
import type {NativeConnection} from '@temporalio/worker';
import type {Server} from './runningTasks';

const TIMEOUT_MS = 5000;
const GRPC_NOT_FOUND = 5;
const ACTIVITY_QUEUE = 2;

// What running tasks ask the Temporal server.
export function createServer(client: Client, connection: NativeConnection): Server {
    const withinTime = <T>(question: () => Promise<T>) => connection.withDeadline(Date.now() + TIMEOUT_MS, question);
    return {
        ping: () => withinTime(() => connection.workflowService.getSystemInfo({})),
        isWanted: info => withinTime(() => isWanted(client, connection, info)),
    };
}

// Whether a task queue has tasks that no worker has taken. The server can repeat its last answer for 5 seconds.
export async function hasWaitingTasks(client: Client, connection: NativeConnection, taskQueue: string): Promise<boolean> {
    const {namespace} = client.options;
    const question = {namespace, taskQueue: {name: taskQueue}, taskQueueType: ACTIVITY_QUEUE, reportStats: true};
    const {stats} = await connection.withDeadline(Date.now() + TIMEOUT_MS, () => connection.workflowService.describeTaskQueue(question));
    return Number(stats?.approximateBacklogCount ?? 0) > 0;
}

// A cancelled job passes the cancel on to its tasks, which can take a while when no worker is connected. So this asks
// about the job as well as the task.
async function isWanted(client: Client, connection: NativeConnection, {taskToken, workflowExecution}: Info): Promise<boolean> {
    const taskId = workflowExecution?.workflowId ?? '';
    try {
        const [{cancelRequested}, job] = await Promise.all([
            connection.workflowService.recordActivityTaskHeartbeat({namespace: client.options.namespace, taskToken}),
            client.workflow.getHandle(taskId.slice(0, taskId.lastIndexOf('/'))).describe(),
        ]);
        return !cancelRequested && job.status.name === 'RUNNING' && !job.raw.workflowExtendedInfo?.cancelRequested;
    } catch (err) {
        if (err instanceof WorkflowNotFoundError || (isGrpcServiceError(err) && err.code === GRPC_NOT_FOUND)) return false;
        throw err;
    }
}
