import {Context} from '@temporalio/activity';
import type {Client} from '@temporalio/client';
import {Worker, type NativeConnection} from '@temporalio/worker';
import {v4 as uuidv4} from 'uuid';
import {pause} from '../common/helpers';
import {getMachineName} from '../common/machine';
import {VERSION} from '../common/version';
import {PRESENCE_INTERVAL_MS, SHUTDOWN_GRACE_TIME, TASK_QUEUE_CORE} from '../constants';
import type {WorkerInfo, WorkerReport} from '../jobs/types';
import {listWorkers, PRESENCE_WORKFLOW} from '../jobs/workers';

const RESTART_INTERVAL_MS = 60 * 1000;

interface Params {
    client: Client;
    connection: NativeConnection;
    profile: string;
    limits: WorkerInfo['limits'];
    getReport: () => WorkerReport;
}

let getReport: () => WorkerReport = () => ({state: 'ready', waitingFor: null, running: []});
const stopped = new AbortController();

// Runs for as long as the worker does.
export async function reportPresence(): Promise<void> {
    const context = Context.current();
    const signal = AbortSignal.any([context.cancellationSignal, stopped.signal]);
    while (!signal.aborted) {
        context.heartbeat(getReport());
        await pause(PRESENCE_INTERVAL_MS, signal);
    }
}

// Lists this worker for `Orchestrator.listWorkers`, until the returned function is called.
export async function startPresence(params: Params): Promise<() => Promise<void>> {
    const {client, connection, profile, limits} = params;
    getReport = params.getReport;
    const id = `worker/${uuidv4()}`;
    const info: WorkerInfo = {id, machine: getMachineName(), pid: process.pid, profile, limits, version: VERSION, startedAt: new Date().toISOString()};
    const worker = await Worker.create({
        connection,
        namespace: client.options.namespace,
        taskQueue: id,
        activities: {reportPresence},
        maxHeartbeatThrottleInterval: PRESENCE_INTERVAL_MS / 2,
        defaultHeartbeatThrottleInterval: PRESENCE_INTERVAL_MS / 2,
        // Ctrl+C reaches this one too, and it reports until the worker's last task has ended.
        shutdownGraceTime: SHUTDOWN_GRACE_TIME,
    });
    // A worker can do its job without being listed.
    const ignore = (err: unknown) => console.warn('Could not list this worker:', err instanceof Error ? err.message : err);
    const running = worker.run().catch(ignore);
    const start = () =>
        client.workflow
            .start(PRESENCE_WORKFLOW, {
                workflowId: id,
                taskQueue: TASK_QUEUE_CORE,
                args: [id],
                memo: {version: VERSION, worker: info},
                workflowIdConflictPolicy: 'USE_EXISTING',
            })
            .catch(ignore);
    await start();
    // It can end early, such as when the server was away for a long time.
    const restart = setInterval(start, RESTART_INTERVAL_MS);

    return async () => {
        clearInterval(restart);
        stopped.abort();
        await client.workflow
            .getHandle(id)
            .terminate('The worker stopped')
            .catch(() => {});
        if (worker.getState() === 'RUNNING') worker.shutdown();
        await running;
    };
}

// Workers that crashed on this machine would otherwise stay listed as lost for an hour.
export async function forgetCrashedWorkers(client: Client): Promise<void> {
    for (const {id, machine, pid} of await listWorkers(client)) {
        if (machine !== getMachineName() || isRunning(pid)) continue;
        await client.workflow
            .getHandle(id)
            .terminate('The worker crashed')
            .catch(() => {});
    }
}

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}
