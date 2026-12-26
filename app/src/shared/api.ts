// What the window can ask the main process for. Everything that crosses is plain data.
import type {Environment, JobDetails, JobSummary, Priority, Task, WorkerStatus} from '../../../src/client';

// Failing tasks of one job. Null means every one the job has.
export interface FailingTasks {
    jobId: string;
    taskIds: Array<string> | null;
}

export type Change =
    | {type: 'retry'; tasks: Array<FailingTasks>}
    // Always names its tasks, so that nothing is skipped that wasn't shown first.
    | {type: 'skip'; tasks: Array<{jobId: string; taskIds: Array<string>}>}
    | {type: 'pause' | 'resume' | 'cancel'; jobIds: Array<string>}
    | {type: 'priority'; jobIds: Array<string>; priority: Priority};

// One job can fail while the others work, so each has its own answer.
export interface ChangeResult {
    changed: Array<string>;
    failed: Array<{jobId: string; message: string}>;
    // Something to know about a change that did work.
    warning: string | null;
}

export interface SkipPreview {
    jobId: string;
    taskIds: Array<string>;
    // Everything that would be skipped, which includes work that needs these tasks.
    total: number;
    also: Array<string>;
}

export interface TaskList {
    tasks: Array<Task>;
    // Higher than the number of tasks when there are too many to show.
    total: number;
}

export interface RecentFrames {
    // How long they took on average, in milliseconds. Null when that isn't known yet.
    averageTime: number | null;
    // The image that was finished last.
    latestPath: string | null;
}

export interface Connection {
    environment: Environment;
    address: string | null;
    version: string;
}

export type MenuItem =
    | {type: 'separator'}
    | {type: 'item'; id: string; label: string; checked?: boolean}
    | {type: 'submenu'; label: string; items: Array<MenuItem>}
    | {type: 'text'; label: string};

export interface Api {
    getConnection(): Promise<Connection>;
    setAddress(address: string): Promise<Connection>;
    listJobs(finished: boolean): Promise<Array<JobSummary>>;
    listWorkers(): Promise<Array<WorkerStatus>>;
    getJob(jobId: string): Promise<JobDetails>;
    // The tasks of one sequence, or the ones outside every sequence. A job of stills has only those.
    listTasks(jobId: string, sequence: number | null): Promise<TaskList>;
    getRecentFrames(jobId: string, framesDone: number): Promise<RecentFrames>;
    previewSkip(tasks: Array<FailingTasks>): Promise<Array<SkipPreview>>;
    change(change: Change): Promise<ChangeResult>;
    // A small picture as a data URL, or null when this Mac can't see the file.
    getPreview(path: string): Promise<string | null>;
    showInFinder(path: string): Promise<void>;
    copyText(text: string): Promise<void>;
    // Shows a right-click menu, and answers with the ID of the chosen item.
    showMenu(items: Array<MenuItem>): Promise<string | null>;
}

export const API_METHODS = [
    'getConnection',
    'setAddress',
    'listJobs',
    'listWorkers',
    'getJob',
    'listTasks',
    'getRecentFrames',
    'previewSkip',
    'change',
    'getPreview',
    'showInFinder',
    'copyText',
    'showMenu',
] as const satisfies ReadonlyArray<keyof Api>;

// Electron wraps errors that cross in words of its own, so they cross as data.
export type Answer = {ok: true; value: unknown} | {ok: false; message: string};

export const CHANNEL = 'render-manager';
export const CHANGE_SERVER = 'change-server';
