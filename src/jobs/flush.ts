import {WorkflowNotFoundError, type Client} from '@temporalio/client';
import {delay} from '../common/helpers';
import {POOL_SIZE} from '../constants';
import {SpotAllocator, type AllocatorState} from './allocator';
import {describeWorkflow, listOpenJobIds} from './lookup';
import {releaseRequested} from './messages';
import {POOLS} from './types';

const SCHEDULED = 1;
const WAIT_LIMIT_MS = 10_000;
const CHECK_INTERVAL_MS = 250;
// Folders are made in moments, so they need no flush.
const WORK_POOLS = POOLS.filter(pool => pool !== 'setup');

type QueuedJob = AllocatorState['jobs'][number];

export interface Flush {
    // How many tasks gave up their spot.
    released: number;
    // How many spots each job got, by job ID.
    given: Map<string, number>;
}

// Takes back the spot of every task that no worker has started, and waits until the queue has given those spots out again.
export async function flushSpots(client: Client, readQueue: () => Promise<AllocatorState>): Promise<Flush> {
    // A job submitted just now can't use a spot until it has its folder.
    const before = await waitForQueue(readQueue, async ({jobs}) => {
        const known = new Set(jobs.map(({id}) => id));
        return !jobs.some(isPreparing) && (await listOpenJobIds(client)).every(id => known.has(id));
    });
    const held = new Set(before.jobs.flatMap(listHeldWork));
    const released = new Set((await Promise.all([...held].map(async id => ((await release(client, id)) ? [id] : [])))).flat());
    if (released.size === 0) return {released: 0, given: new Map()};

    const after = await waitForQueue(readQueue, async state => !state.jobs.some(job => isMoving(job, released)) && !hasSpotToGive(state));
    const given = after.jobs.map(job => [job.id, listHeldWork(job).filter(id => !held.has(id)).length] as const);
    return {released: released.size, given: new Map(given.filter(([, count]) => count > 0))};
}

// A busy queue may never stand still, and a missing drive can hold up a folder, so this gives up after a while.
async function waitForQueue(readQueue: () => Promise<AllocatorState>, check: (state: AllocatorState) => Promise<boolean>): Promise<AllocatorState> {
    const deadline = Date.now() + WAIT_LIMIT_MS;
    for (;;) {
        const state = await readQueue();
        if ((await check(state)) || Date.now() >= deadline) return state;
        await delay(CHECK_INTERVAL_MS);
    }
}

// A worker that takes the task between these two steps stops it again. It has only just started, so little is lost.
async function release(client: Client, workflowId: string): Promise<boolean> {
    const task = await describeWorkflow(client, workflowId);
    const activity = task?.raw.pendingActivities?.[0];
    if (task?.status.name !== 'RUNNING' || (activity && activity.state !== SCHEDULED)) return false;
    try {
        await client.workflow.getHandle(workflowId).signal(releaseRequested);
        return true;
    } catch (err) {
        // It ended just now.
        if (err instanceof WorkflowNotFoundError) return false;
        throw err;
    }
}

function listHeldWork({held}: QueuedJob): Array<string> {
    return WORK_POOLS.flatMap(pool => held[pool]);
}

function isPreparing(job: QueuedJob): boolean {
    const isMakingFolder = job.waiting.setup > 0 || job.held.setup.length > 0;
    return isMakingFolder && listHeldWork(job).length === 0 && WORK_POOLS.every(pool => job.waiting[pool] === 0);
}

function isMoving(job: QueuedJob, released: Set<string>): boolean {
    return job.starting.length > 0 || POOLS.some(pool => job.sent[pool] !== job.received[pool]) || listHeldWork(job).some(id => released.has(id));
}

function hasSpotToGive(state: AllocatorState): boolean {
    return new SpotAllocator(POOL_SIZE, 0, structuredClone(state)).next() !== undefined;
}
