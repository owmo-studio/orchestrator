import type {Tag} from './jobs/types';

// The test server from `npm run server:test`. Its port differs from the production server's, so the two can't be confused.
export const TEST_TEMPORAL_ADDRESS = 'localhost:7234';

// Task Queues
export const TASK_QUEUE_CORE = 'core';
export const TASK_QUEUE_SETUP = 'setup';
export const TASK_QUEUE_SCRIPT = 'script';

// Jobs
export const QUEUE_WORKFLOW_ID = 'orchestrator-queue';
// How many tasks of each type are handed to workers at once, across all jobs. A new urgent job waits for no more than these.
export const POOL_SIZE = 10;
// How long a task waits after it first fails. The wait doubles with each failure, up to the longest.
export const FIRST_RETRY_WAIT_MS = 60 * 1000;
export const MAX_RETRY_WAIT_MS = 24 * 60 * 60 * 1000;
// A job with this many failing tasks starts nothing new until some of them work or are skipped.
export const MAX_FAILING = 100;
// These two don't count as failures, and the task goes straight back in line.
// Marks a task that ended only because its worker was stopped.
export const WORKER_STOPPED = 'WorkerStopped';
// Marks a task that a worker handed back because it was already running one that needs the same slot.
export const WORKER_BUSY = 'WorkerBusy';
// How often to look for jobs and tasks that were ended without telling the queue.
export const LOST_WORK_CHECK_INTERVAL = '30 seconds';
// Workers normally keep a copy of each job in memory. That is off because of a fault in Temporal's SDK (1.28.0): asking
// about a job just as a worker restarts can put the copy out of step with the job's history, and a later restart then
// leaves the job stuck. Without a copy, workers read the job's history again for each step.
export const MAX_CACHED_WORKFLOWS = 0;
// How many steps and questions a worker handles at once. Each has 10 seconds from when it's picked up, so a slow worker
// that takes many finishes none in time.
export const MAX_WORKFLOW_TASKS = 5;
// Jobs and the queue continue in a new run after this many events, so that reading their history stays quick.
export const MAX_HISTORY_EVENTS = 400;
export const MAX_CORE_ACTIVITIES = 5;
export const MAX_SETUP_ACTIVITIES = 5;

// These keep a job's saved state well below Temporal's 2 MB limit.
export const MAX_SEEDS = 10_000;
export const MAX_SEQUENCES = 2000;
export const MAX_FRAMES = 1_000_000;
// In bytes, for all of a job's scripts together. Each script task holds a copy of its own script too.
export const MAX_SCRIPTS_SIZE = 100_000;
// These keep file names, such as <seed>.<frame>.png, within the 255 characters a drive allows.
export const MAX_SEED_LENGTH = 200;
export const MAX_PADDING = 20;

// In bytes, for all the files that a job brings along, before they are zipped. They are held in memory while they're packed.
export const MAX_PAYLOAD_SIZE = 1_000_000_000;
// How long a payload that can't be deleted, such as on a drive that's away, is tried again.
export const PAYLOAD_REMOVAL_TIMEOUT = '30 days';
// How often a worker looks for unpacked files of jobs that have ended.
export const PAYLOAD_CHECK_INTERVAL_MS = 60 * 1000;

// Lost Contact
// How long an execute task or script can go without contact before its machine counts as lost. A frame on a
// crashed machine waits this long before another machine can take it.
export const HEARTBEAT_TIMEOUT = '5 minutes';

// Workers
// How often a worker reports what it's doing, and when to count it as lost.
export const PRESENCE_INTERVAL_MS = 5000;
export const LOST_CONTACT_AFTER_MS = 60 * 1000;
// Longer than any task can take, so stopping a worker lets its current work finish.
export const SHUTDOWN_GRACE_TIME = '30 days';

// Render Limits
export const MAX_RENDER_DURATION_MS = 24 * 60 * 60 * 1000 - 60 * 1000;
// An execute task enforces its own render limit, and can then wait a long time for its drive to return.
export const EXECUTE_TIMEOUT = '30 days';
export const SCRIPT_TIMEOUT = '24 hours';
// The limit for a job that sets none.
export const DEFAULT_RENDER_DURATION_MS: Record<Tag, number> = {
    general: 8 * 60 * 60 * 1000,
    dedicated: MAX_RENDER_DURATION_MS,
};
