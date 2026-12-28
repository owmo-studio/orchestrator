import {proxyActivities} from '@temporalio/workflow';
import type * as activities from '../activities';
import {TASK_QUEUE_SETUP} from '../constants';

// Deletes a job's payload once the job has ended. It's separate from the job, which would otherwise stay open while the drive
// is away.
export async function payloadRemoval(payloadPath: string): Promise<void> {
    const {removePayload} = proxyActivities<typeof activities>({
        taskQueue: TASK_QUEUE_SETUP,
        startToCloseTimeout: '1 minute',
        retry: {initialInterval: '1 minute', backoffCoefficient: 2, maximumInterval: '1 day'},
    });
    await removePayload(payloadPath);
}
