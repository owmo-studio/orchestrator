import {proxyActivities} from '@temporalio/workflow';
import type {reportPresence} from '../workers/presence';

// Stays open while a worker runs, so that the worker can be listed. The worker's own activity reports what it's doing.
export async function workerPresence(taskQueue: string): Promise<void> {
    const activities = proxyActivities<{reportPresence: typeof reportPresence}>({
        taskQueue,
        scheduleToStartTimeout: '1 minute',
        startToCloseTimeout: '365 days',
        // A worker that crashed stays listed as lost for this long.
        heartbeatTimeout: '1 hour',
        retry: {maximumAttempts: 1},
    });
    // The worker starts this again if it ends early.
    await activities.reportPresence().catch(() => {});
}
