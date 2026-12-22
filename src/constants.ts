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

// Work Management
export const MAX_CHILD_FRAMES = 1000;
export const MAX_WORKFLOW_COMMAND_BATCH = 25;
export const MAX_CONTINUATION_CHUNK_SIZE = 500;
export const MAX_SEQUENCE_SEEDS_PER_RUN = 100;
export const MAX_CORE_ACTIVITIES = 5;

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
