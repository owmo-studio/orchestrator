import type {CaptureType, JobType} from './interfaces';

// The test server from `npm run server:test`. Its port differs from the production server's, so the two can't be confused.
export const TEST_TEMPORAL_ADDRESS = 'localhost:7234';

// Task Queues
export const TASK_QUEUE_CORE = 'core';
export const TASK_QUEUE_SETUP = 'setup';
export const JOB_TASK_QUEUES: Record<JobType, string> = {
    capture: 'capture',
    captureHeavy: 'capture-heavy',
    script: 'script',
};

// Jobs
export const QUEUE_WORKFLOW_ID = 'orchestrator-queue';
// How many tasks of each type are handed to workers at once, across all jobs. A new urgent job waits for no more than these.
export const POOL_SIZE = 10;
// How often a task may fail before it is suspended and waits for a decision.
export const MAX_RUNS = 3;
export const RETRY_DELAY = '5 seconds';
// A job with this many suspended tasks starts nothing new until some are retried or skipped.
export const MAX_SUSPENDED = 100;
// These two failures don't use up one of a task's runs.
// Marks a task that ended only because its worker was stopped.
export const WORKER_STOPPED = 'WorkerStopped';
// Marks a task that a machine handed back because it can't see the drive the task writes to.
export const DRIVE_MISSING = 'DriveMissing';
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
// These keep file names, such as <seed>.<frame>.png, within the 255 characters a drive allows.
export const MAX_SEED_LENGTH = 200;
export const MAX_PADDING = 20;

// Lost Contact
// How long a capture or script can go without contact before its machine counts as lost. A frame on a
// crashed machine waits this long before another machine can take it.
export const HEARTBEAT_TIMEOUT = '5 minutes';

// Workers
// How long a new worker only moves jobs along before it takes frames and scripts. If it was the only one, this gives
// the spots it left to the most important jobs first.
export const HEAD_START_MS = 3000;
// How often a worker reports what it's doing, and when to count it as lost.
export const PRESENCE_INTERVAL_MS = 5000;
export const LOST_CONTACT_AFTER_MS = 60 * 1000;
// Longer than any task can take, so stopping a worker lets its current work finish.
export const SHUTDOWN_GRACE_TIME = '30 days';

// Render Limits
export const RENDER_TIMEOUT_MS = 24 * 60 * 60 * 1000 - 60 * 1000;
// A capture enforces its own render limit, and can then wait a long time for its drive to return.
export const CAPTURE_TIMEOUT = '30 days';
export const SCRIPT_TIMEOUT = '24 hours';
export const MAX_RENDER_DURATION_MS: Record<CaptureType, number> = {
    capture: 8 * 60 * 60 * 1000,
    captureHeavy: RENDER_TIMEOUT_MS,
};
