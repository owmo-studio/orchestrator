import type {CaptureType, JobType} from './interfaces';

export const DEV_TEMPORAL_ADDRESS = 'localhost:7233';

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

// Browser Instances
export const MAX_BROWSER_RSS_MB = 8192;
export const MAX_BROWSER_RSS_GROWTH_MB = 1024;
export const MAX_BROWSER_RSS_GROWTH_FACTOR = 1.8;

// Render Limits
// One minute short of the capture activity's 24 hour startToCloseTimeout, so the capture reports its own timeout.
export const RENDER_TIMEOUT_MS = 24 * 60 * 60 * 1000 - 60 * 1000;
export const MAX_RENDER_DURATION_MS: Record<CaptureType, number> = {
    capture: 8 * 60 * 60 * 1000,
    captureHeavy: RENDER_TIMEOUT_MS,
};
