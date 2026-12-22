import {defineQuery, defineSignal, defineUpdate} from '@temporalio/workflow';
import type {JobReport} from './allocator';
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
export interface TaskFailed {
    id: string;
    start: number;
    runs: number;
    failure: TaskFailure;
}
export type TaskEnded = {id: string; start: number; runs: number} & (
    {outcome: 'finished'; result: TaskResult} | {outcome: 'suspended'; failure: TaskFailure} | {outcome: 'cancelled'}
);
export const taskFailed = defineSignal<[TaskFailed]>('taskFailed');
export const taskEnded = defineSignal<[TaskEnded]>('taskEnded');

// Client to job. Null means every suspended task. Each answers with the tasks it changed.
export const retryTasks = defineUpdate<Array<string>, [ids: Array<string> | null]>('retryTasks');
export const skipTasks = defineUpdate<Array<string>, [ids: Array<string> | null]>('skipTasks');
export const setPaused = defineUpdate<void, [paused: boolean]>('setPaused');
export const setPriority = defineUpdate<void, [Priority]>('setPriority');
export const getDetails = defineQuery<JobDetails>('getDetails');
export const getTasks = defineQuery<TaskPage, [filter: TaskFilter, runningIds: Array<string>]>('getTasks');
// The workflow of each task that holds a spot, by task ID.
export const getTaskWorkflows = defineQuery<Record<string, string>>('getTaskWorkflows');
