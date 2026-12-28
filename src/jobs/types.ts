// Plain data that describes jobs. The terminal commands use it now, and a UI can use the same shapes.
import type {ScriptConfig} from '../interfaces';

export const PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];

// Which workers may run a job's execute tasks. A worker's profile lists the tags it takes.
export const TAGS = ['general', 'dedicated'] as const;
export type Tag = (typeof TAGS)[number];

export interface JobDefinition {
    name: string;
    priority: Priority;
    tag: Tag;
    // Folder everything is written to. The job creates its last part if needed, so the rest must exist.
    outputPath: string;
    // One sequence per seed, or one still frame per seed when there is no `sequence`.
    seeds: Array<string>;
    sequence?: {
        // Such as "0-99" or "1,5,10-20".
        frames: string;
        fps: number;
        padding: number;
        perSeedDirectory: boolean;
    };
    width: number;
    height: number;
    // Render time allowed for each frame. Left out, it is the limit for the job's tag.
    frameTimeLimitMinutes?: number;
    // Settings for one kind of renderer, kept apart from the ones every job needs.
    renderer: {type: 'browser'; devicePixelRatio: number} & Artwork;
    scripts?: ScriptConfig;
}

// A page on a server that somebody keeps running, or files that go with the job and that each worker hosts for itself.
export type Artwork = {url: string} | PackedArtwork;

export type PackedArtwork = ({commit: Commit} | {folder: string}) & {
    // The rest of the address, such as "/?samples=8".
    page: string;
};

export interface Commit {
    repo: string;
    // A tag, a branch or a full hash. Always the full hash once the job is submitted.
    ref: string;
    // A command that makes the files, such as "npm ci && npm run build".
    build?: string;
    // The folder of the repo to host. All of it if left out.
    folder?: string;
}

export const JOB_FILE_FORMAT = 2;

// What `job.json` holds. The ID and time say which job wrote the folder, and aren't used when the file is submitted again.
export type JobFile = {format: typeof JOB_FILE_FORMAT; id: string; submittedAt: string} & JobDefinition;

// Each tag has a task queue of its own, because a worker can only choose its work by queue.
export type ExecuteQueue = `execute-${Tag}`;
export const getExecuteQueue = (tag: Tag): ExecuteQueue => `execute-${tag}`;

// Each pool holds a limited number of tasks across all jobs. Its name is also the task queue they go to.
export type Pool = ExecuteQueue | 'script' | 'setup';
export const POOLS: ReadonlyArray<Pool> = [...TAGS.map(getExecuteQueue), 'script', 'setup'];

// execute: needs the whole machine, such as a frame. script: light work that runs alongside.
export type TaskKind = 'setup' | 'script' | 'execute';

// waiting: needs earlier work, or a spot in its pool. queued: has a spot, and waits for a worker.
// failing: failed, and has no spot until it tries again. It keeps trying until it works or is skipped.
export const TASK_STATES = ['waiting', 'queued', 'running', 'failing', 'skipped', 'done'] as const;
export type TaskState = (typeof TASK_STATES)[number];

export interface Task {
    // Names the task within its job, such as "s2-f57" for frame 57 of the second sequence.
    id: string;
    kind: TaskKind;
    label: string;
    // Position of the sequence, from 1. Null for the job's own tasks and for still frames.
    sequence: number | null;
    // The frame's number in its sequence, or the still's position from 1. Null for other tasks.
    frame: number | null;
    seed: string | null;
    state: TaskState;
    // How often it failed since it started or was last retried.
    failures: number;
    // From the latest failure, and kept while the task runs again.
    error: string | null;
    // Where the task runs, or last ran. Null until known, and kept for the job's most recent tasks only.
    machine: string | null;
    startedAt: string | null;
    // For a failing task, when it last failed.
    finishedAt: string | null;
    // When a failing task tries again. Null once it only needs a spot.
    retryAt: string | null;
    outputPath: string | null;
    // What a running task can't go on without, such as a drive that its machine can't see.
    waitingFor: string | null;
}

export interface FrameCounts {
    total: number;
    waiting: number;
    active: number;
    failing: number;
    skipped: number;
    done: number;
}

// needs-attention: at least one task failed and hasn't worked since. Other work in the job may still be running.
// waiting: nothing in the job has a spot in a pool.
export type JobStatus = 'waiting' | 'running' | 'paused' | 'needs-attention' | 'cancelling' | 'done' | 'cancelled' | 'failed';

export interface JobSummary {
    id: string;
    name: string;
    status: JobStatus;
    paused: boolean;
    priority: Priority;
    tag: Tag;
    // The Orchestrator version that submitted the job.
    version: string;
    outputPath: string;
    submittedAt: string;
    finishedAt: string | null;
    sequenceCount: number;
    frames: FrameCounts;
    failingTasks: number;
}

export interface SequenceSummary {
    // Null for the group that holds a job's still frames.
    sequence: number | null;
    seed: string | null;
    outputPath: string;
    status: 'waiting' | 'running' | 'needs-attention' | 'done';
    frames: FrameCounts;
}

export interface JobDetails extends JobSummary {
    definition: JobDefinition;
    sequences: Array<SequenceSummary>;
    // Everything that failed and hasn't worked since. What is running again is in `active` too.
    failing: Array<Task>;
    // Everything that has a spot in a pool.
    active: Array<Task>;
    // The first 500.
    skipped: Array<Task>;
}

export interface TaskFilter {
    states?: Array<TaskState>;
    sequence?: number;
    offset?: number;
    limit?: number;
}

export interface TaskPage {
    tasks: Array<Task>;
    // How many tasks match the filter, before `offset` and `limit`.
    total: number;
}

// stopping: finishes its tasks and takes no more. lost-contact: crashed, asleep, or can't reach the server.
export type WorkerState = 'ready' | 'stopping' | 'lost-contact';

export interface WorkerTask {
    jobId: string;
    taskId: string;
    label: string;
    // Such as the drive that a finished frame can't be saved to.
    waitingFor: string | null;
}

// What a worker says about itself every few seconds.
export interface WorkerReport {
    state: WorkerState;
    running: Array<WorkerTask>;
}

export interface WorkerLimits {
    // The tags it takes, most important first. However many there are, it runs one execute task at a time.
    execute: Array<Tag>;
    // How many scripts it runs at once.
    script: number;
}

export interface WorkerInfo {
    id: string;
    // A machine can run several workers.
    machine: string;
    pid: number;
    profile: string;
    // How many tasks of each type it runs at once.
    limits: WorkerLimits;
    version: string;
    startedAt: string;
}

// How many of a job's tasks something was done to.
export interface JobTasks {
    id: string;
    name: string;
    priority: Priority;
    tasks: number;
}

// What flushing the queue did.
export interface FlushResult {
    // How many waiting tasks gave up their spot.
    released: number;
    // The jobs that got those spots, in the order they run.
    given: Array<JobTasks>;
}

export interface WorkerStatus extends WorkerInfo, WorkerReport {
    lastSeenAt: string;
}

// What a finished run reports about itself.
export interface TaskResult {
    machine: string;
    startedAt: number;
    finishedAt: number;
}

export interface TaskFailure {
    message: string;
    machine: string | null;
    failedAt: number;
}
