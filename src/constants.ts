import type {CaptureType, JobType} from './interfaces';

// The test server from `npm run temporal`. Its port differs from the production server's, so the two can't be confused.
export const TEST_TEMPORAL_ADDRESS = 'localhost:7234';

// Task Queues
export const TASK_QUEUE_CORE = 'core';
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
// Marks a task that ended only because its worker was stopped.
export const WORKER_STOPPED = 'WorkerStopped';
// Failures that don't use up one of a task's runs.
export const UNCOUNTED_FAILURES = [WORKER_STOPPED];
// How often to look for jobs and tasks that were ended without telling the queue.
export const LOST_WORK_CHECK_INTERVAL = '30 seconds';
export const MAX_CORE_ACTIVITIES = 5;

// These keep a job's saved state well below Temporal's 2 MB limit.
export const MAX_SEEDS = 10_000;
export const MAX_SEQUENCES = 2000;
export const MAX_FRAMES = 1_000_000;

// Lost Contact
// How long a capture or script can go without contact before its machine counts as lost. A frame on a
// crashed machine waits this long before another machine can take it.
export const HEARTBEAT_TIMEOUT = '5 minutes';

// Render Limits
// One minute short of the capture activity's 24 hour startToCloseTimeout, so the capture reports its own timeout.
export const RENDER_TIMEOUT_MS = 24 * 60 * 60 * 1000 - 60 * 1000;
export const MAX_RENDER_DURATION_MS: Record<CaptureType, number> = {
    capture: 8 * 60 * 60 * 1000,
    captureHeavy: RENDER_TIMEOUT_MS,
};
