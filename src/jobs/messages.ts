import {defineQuery, defineSignal, defineUpdate} from '@temporalio/workflow';
import type {AllocatorState, JobReport} from './allocator';
import type {JobDetails, Pool, Priority, TaskFilter, TaskFailure, TaskPage, TaskResult} from './types';

// Job to queue
export const jobReported = defineSignal<[JobReport]>('jobReported');
export const jobClosed = defineSignal<[jobId: string]>('jobClosed');

// Queue to job
export interface SpotGrant {
    pool: Pool;
    queueStartedAt: number;
}
export const spotGranted = defineSignal<[SpotGrant]>('spotGranted');
// Sent by a queue that has just started and doesn't know the job yet.
export const reportRequested = defineSignal('reportRequested');
// Task workflows that were ended without telling their job.
export const tasksLost = defineSignal<[workflowIds: Array<string>]>('tasksLost');

// Task to job
export type TaskEnded = {id: string; start: number} & (
    {outcome: 'finished'; result: TaskResult} | {outcome: 'failed'; failure: TaskFailure} | {outcome: 'cancelled'} | {outcome: 'released'}
);
export const taskEnded = defineSignal<[TaskEnded]>('taskEnded');

// Client to task. Gives up its spot, and goes back to its job.
export const releaseRequested = defineSignal('releaseRequested');

// Client to queue
export const getSpots = defineQuery<AllocatorState>('getSpots');

// Client to job. Null means every failing task. Each answers with the tasks it was asked to change.
export const retryTasks = defineUpdate<Array<string>, [ids: Array<string> | null]>('retryTasks');
export const skipTasks = defineUpdate<Array<string>, [ids: Array<string> | null]>('skipTasks');
export const setPaused = defineUpdate<void, [paused: boolean]>('setPaused');
export const setPriority = defineUpdate<void, [Priority]>('setPriority');
// Each question makes a worker read the job's history, so this answers everything a view needs at once.
export interface JobSnapshot {
    details: JobDetails;
    // The workflow of each task that holds a spot, by task ID.
    taskWorkflows: Record<string, string>;
}
export const getDetails = defineQuery<JobSnapshot>('getDetails');
export const getTasks = defineQuery<TaskPage, [filter: TaskFilter, runningIds: Array<string>]>('getTasks');
export const previewSkip = defineQuery<TaskPage, [ids: Array<string>]>('previewSkip');
export const getTaskWorkflows = defineQuery<JobSnapshot['taskWorkflows']>('getTaskWorkflows');
