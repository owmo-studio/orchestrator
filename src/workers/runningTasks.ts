import {ApplicationFailure, Context} from '@temporalio/activity';
import {delay} from '../common/helpers';
import {getMachineName} from '../common/machine';
import {WORKER_STOPPED} from '../constants';
import type {TaskResult} from '../jobs/types';

const SERVER_CHECK_INTERVAL_MS = 5000;

const running = new Set<{label: string}>();
let checkServer: () => Promise<unknown> = async () => {};
const stopNow = new AbortController();

export function listRunningTasks(): Array<string> {
    return [...running].map(({label}) => label);
}

// Ends every running task and hands it straight back to the queue.
export function stopRunningTasks(): void {
    stopNow.abort(
        ApplicationFailure.create({
            type: WORKER_STOPPED,
            message: 'The worker was stopped before this task finished',
        }),
    );
}

// Sets how to find out whether the server can be reached. It must fail quickly when it can't.
export function setServerCheck(check: () => Promise<unknown>): void {
    checkServer = check;
}

// Temporal drops a result it can't deliver, and the finished work would then run again.
async function waitForServer(task: {label: string}, signal: AbortSignal): Promise<void> {
    const {label} = task;
    while (!signal.aborted) {
        try {
            await checkServer();
            task.label = label;
            return;
        } catch {
            if (task.label === label) console.warn(`Can't reach the Temporal server. Keeping the result of ${label} until it answers.`);
            task.label = `${label} (waiting for the server)`;
            Context.current().heartbeat();
            await Promise.race([delay(SERVER_CHECK_INTERVAL_MS), new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}))]);
        }
    }
}

// Runs an activity's work with a signal that covers both Temporal cancelling it and this worker being stopped.
// The result also says where and when it ran.
export async function runTask<T extends object | void>(label: string, work: (signal: AbortSignal) => Promise<T>): Promise<T & TaskResult> {
    const signal = AbortSignal.any([Context.current().cancellationSignal, stopNow.signal]);
    signal.throwIfAborted();
    const task = {label};
    running.add(task);
    const startedAt = Date.now();
    try {
        const result = await work(signal);
        return {...result, machine: getMachineName(), startedAt, finishedAt: Date.now()};
    } finally {
        await waitForServer(task, signal);
        running.delete(task);
    }
}
