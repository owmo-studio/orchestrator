import {ApplicationFailure, CancelledFailure, Context, type Info} from '@temporalio/activity';
import {pause} from '../common/helpers';
import {showTrouble} from '../common/logging';
import {getMachineName} from '../common/machine';
import {shorten} from '../common/text';
import {WORKER_STOPPED} from '../constants';
import type {TaskOrigin} from '../interfaces';
import type {TaskResult} from '../jobs/types';
import {TaskLog} from './taskLog';

const SERVER_CHECK_INTERVAL_MS = 5000;

export interface RunningTask {
    jobId: string;
    taskId: string;
    label: string;
    // What it can't go on without, such as a drive.
    waitingFor: string | null;
    log: TaskLog;
}

interface TaskOptions extends TaskOrigin {
    label: string;
    // Too quick and too common to show, unless it fails.
    isMinor?: boolean;
}

// Both must fail quickly when the server can't be reached.
export interface Server {
    ping: () => Promise<unknown>;
    // Whether the server still wants this task's work, which belongs to this job.
    isWanted: (info: Info, jobId: string) => Promise<boolean>;
}

const running = new Set<RunningTask>();
let server: Server = {ping: async () => {}, isWanted: async () => true};
const stopNow = new AbortController();

export function listRunningTasks(): Array<Readonly<RunningTask>> {
    return [...running];
}

export function describeRunningTasks(): Array<string> {
    return [...running].map(({label, waitingFor}) => (waitingFor ? `${label} (waiting for ${waitingFor})` : label));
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

export function setServer(newServer: Server): void {
    server = newServer;
}

// Temporal drops a result it can't deliver, and the finished work would then run again.
async function waitForServer(task: RunningTask, signal: AbortSignal): Promise<void> {
    await askServer(task, signal, server.ping);
}

// A cancel can't reach a machine that is offline, so this asks the server before a finished file takes its place.
export async function confirmWanted(task: RunningTask, signal: AbortSignal): Promise<void> {
    const {info} = Context.current();
    const isWanted = await askServer(task, signal, () => server.isWanted(info, task.jobId));
    signal.throwIfAborted();
    if (!isWanted) throw new CancelledFailure('The job ended before this was finished');
}

// Asks until the server answers. Undefined if the task was stopped first.
async function askServer<T>(task: RunningTask, signal: AbortSignal, question: () => Promise<T>): Promise<T | undefined> {
    while (!signal.aborted) {
        try {
            const answer = await question();
            task.waitingFor = null;
            return answer;
        } catch {
            if (!task.waitingFor) showTrouble('NO SERVER', `Can't reach the Temporal server. Keeping the result of ${task.label} until it answers.`);
            task.waitingFor = 'the server';
            Context.current().heartbeat();
            await pause(SERVER_CHECK_INTERVAL_MS, signal);
        }
    }
}

// Runs an activity's work with a signal that covers both Temporal cancelling it and this worker being stopped.
// The result also says where and when it ran.
export async function runTask<T extends object | void>(
    {label, isMinor = false, ...origin}: TaskOptions,
    work: (signal: AbortSignal, task: RunningTask) => Promise<T>,
): Promise<T & TaskResult> {
    const context = Context.current();
    const signal = AbortSignal.any([context.cancellationSignal, stopNow.signal]);
    signal.throwIfAborted();
    const log = new TaskLog(label, origin);
    const task: RunningTask = {jobId: origin.jobId, taskId: origin.taskId, label, waitingFor: null, log};
    running.add(task);
    const startedAt = Date.now();
    if (!isMinor) log.started();
    try {
        const result = await work(signal, task);
        const finishedAt = Date.now();
        if (!isMinor) log.finished();
        return {...result, machine: getMachineName(), startedAt, finishedAt};
    } catch (err) {
        shortenError(err);
        log.failed(err, signal.aborted);
        throw err;
    } finally {
        log.close();
        task.waitingFor = null;
        await waitForServer(task, signal);
        running.delete(task);
    }
}

// Its stack starts with the same message.
function shortenError(err: unknown): void {
    if (!(err instanceof Error)) return;
    const {message, stack} = err;
    const short = shorten(message);
    if (short === message) return;
    err.message = short;
    err.stack = stack?.replace(message, () => short);
}
