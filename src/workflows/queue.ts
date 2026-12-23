import {condition, continueAsNew, getExternalWorkflowHandle, log, proxyActivities, setHandler, sleep} from '@temporalio/workflow';
import type * as activities from '../activities';
import {LOST_WORK_CHECK_INTERVAL, POOL_SIZE} from '../constants';
import {SpotAllocator, type AllocatorState, type Spot} from '../jobs/allocator';
import {getSpots, jobClosed, jobReported, reportRequested, spotGranted, tasksLost} from '../jobs/messages';
import {isHistoryLong} from './history';

export interface QueueInput {
    carried?: {allocator: AllocatorState; queueStartedAt: number; orphanChecks: number};
    // Shorter in tests.
    lostWorkCheckInterval?: number;
}

// Temporal's list of workflows can be a moment behind, so one look isn't enough.
const ORPHAN_CHECKS = 2;

const {findClosedWorkflows, findOrphanedTasks, listOpenJobs} = proxyActivities<typeof activities>({
    startToCloseTimeout: '1 minute',
});

// The one queue that every job shares. It hands out the spots in each task pool, and never ends.
export async function queue(input: QueueInput = {}): Promise<void> {
    const {carried, lostWorkCheckInterval} = input;
    const queueStartedAt = carried?.queueStartedAt ?? Date.now();
    const allocator = new SpotAllocator(POOL_SIZE, queueStartedAt, carried?.allocator);
    // Messages that would be lost if the queue continued in a new run now.
    let sending = 0;
    let nextSpot: Spot | undefined;
    // How many times to look for tasks whose job has gone. A new queue can't know what happened before it.
    let orphanChecks = carried?.orphanChecks ?? ORPHAN_CHECKS;

    setHandler(jobReported, report => allocator.report(report));
    setHandler(jobClosed, jobId => allocator.remove(jobId));
    setHandler(getSpots, () => allocator.state);

    async function sendSpot({jobId, pool}: Spot) {
        sending++;
        try {
            await getExternalWorkflowHandle(jobId).signal(spotGranted, {pool, queueStartedAt});
        } catch (err) {
            log.warn('A job ended without telling the queue', {jobId, error: String(err)});
            await dropJob(jobId);
        } finally {
            sending--;
        }
    }

    // Gives a job's spots back, and stops the work it left behind.
    async function dropJob(jobId: string) {
        const held = allocator.listHeld(jobId);
        allocator.remove(jobId);
        // It may have started tasks that it had no time to report.
        orphanChecks = ORPHAN_CHECKS;
        await cancelTasks(held);
    }

    async function cancelTasks(ids: Array<string>) {
        sending++;
        await Promise.all(
            ids.map(id =>
                getExternalWorkflowHandle(id)
                    .cancel()
                    .catch(() => {}),
            ),
        );
        sending--;
    }

    // Jobs outlive the queue if it is ended by hand, so a new one asks them where they are.
    async function findOpenJobs() {
        const ids = await listOpenJobs();
        await Promise.all(
            ids.map(id =>
                getExternalWorkflowHandle(id)
                    .signal(reportRequested)
                    .catch(() => {}),
            ),
        );
    }

    async function checkForLostWork() {
        for (;;) {
            await condition(() => allocator.jobIds.length > 0 || orphanChecks > 0);
            await sleep(lostWorkCheckInterval ?? LOST_WORK_CHECK_INTERVAL);
            if (orphanChecks > 0) {
                orphanChecks--;
                await cancelTasks(await findOrphanedTasks());
            }
            const jobs = allocator.jobIds.map(id => ({id, started: allocator.listStarted(id)}));
            const closed = new Set(await findClosedWorkflows(jobs.flatMap(({id, started}) => [id, ...started])));
            for (const {id, started} of jobs) {
                if (closed.has(id)) {
                    await dropJob(id);
                    continue;
                }
                // The job ignores any that ended normally since it last reported.
                const lost = started.filter(taskId => closed.has(taskId));
                if (lost.length > 0)
                    await getExternalWorkflowHandle(id)
                        .signal(tasksLost, lost)
                        .catch(() => {});
            }
        }
    }

    if (!carried) await findOpenJobs();
    void checkForLostWork();

    for (;;) {
        await condition(() => {
            nextSpot = allocator.next();
            return nextSpot !== undefined || (isHistoryLong() && sending === 0);
        });
        if (!nextSpot) break;
        void sendSpot(nextSpot);
    }
    await continueAsNew<typeof queue>({...input, carried: {allocator: allocator.state, queueStartedAt, orphanChecks}});
}
