import {promises as fs} from 'fs';
import * as path from 'path';
import * as activity from '@temporalio/activity';
import {callDrive} from '../common/drives';
import {assertDirectoryWritable, delay} from '../common/helpers';
import {logActivity} from '../common/logging';
import {stopProcessTree} from '../common/processGroup';
import {ScriptExec} from '../interfaces';
import type {TaskResult} from '../jobs/types';
import {DriveWatch} from '../workers/driveWatch';
import {runTask} from '../workers/runningTasks';
import {WorkerRun} from '../workers/workerRun';
import {spawn} from 'child_process';

const HEARTBEAT_INTERVAL_MS = 2000;
// The end of the error output usually holds the cause, and Temporal limits how much a failure can carry.
const MAX_ERROR_OUTPUT_LENGTH = 10_000;
// How long to wait for the last output of a script that failed.
const LAST_OUTPUT_TIMEOUT_MS = 1000;

export async function executeScript(params: ScriptExec): Promise<TaskResult> {
    return runTask(`script ${path.basename(params.script.path)}`, signal => DriveWatch.current.guard(params.execPath, signal, () => run(params, signal)));
}

async function run(params: ScriptExec, signal: AbortSignal): Promise<void> {
    const context = activity.Context.current();
    const log = (type: 'info' | 'warn' | 'error', status: string, message?: string, data?: object) =>
        logActivity({context, type, label: 'executeScript', status, message, data});

    log('info', 'INVOKED', params.label, params);

    await callDrive(() => validate(params));
    signal.throwIfAborted();

    // The script leads its own process group, so it can be stopped along with everything it starts.
    // It gets no input, because a program in a background group is suspended when it reads the terminal.
    const script = spawn('bash', [params.script.path, params.execPath, ...(params.args ?? [])], {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: {...process.env, ...WorkerRun.current.scriptEnvironment},
    });

    let errorOutput = '';
    script.stdout.setEncoding('utf8').on('data', (data: string) => log('info', 'CONSOLE', data));
    script.stderr.setEncoding('utf8').on('data', (data: string) => {
        errorOutput = (errorOutput + data).slice(-MAX_ERROR_OUTPUT_LENGTH);
        log('warn', 'CONSOLE_ERROR', data);
    });

    const {pid} = script;

    // Another run could start as soon as this one ends, so wait until nothing is left.
    async function stopScript() {
        if (!pid) return;
        try {
            const stopped = await stopProcessTree(pid);
            if (stopped !== 'already-stopped') log('info', 'STOPPED', stopped);
        } catch (err) {
            log('error', 'STOP_FAILED', String(err));
        }
    }

    let onAbort!: () => void;
    let untrack = () => {};
    let heartbeat: NodeJS.Timeout | undefined;
    try {
        try {
            if (pid) untrack = WorkerRun.current.trackScript(pid);
        } catch (err) {
            // An unrecorded script would be left running after a crash.
            await stopScript();
            throw err;
        }
        heartbeat = setInterval(() => context.heartbeat(), HEARTBEAT_INTERVAL_MS);
        await new Promise<void>((resolve, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, {once: true});
            script.on('error', reject);
            const closed = new Promise<void>(resolveClosed => script.on('close', () => resolveClosed()));
            script.on('exit', (code, exitSignal) => {
                if (code === 0) return void closed.then(resolve);
                // Programs that a failed script left running would hold its output open.
                void stopScript()
                    .then(() => Promise.race([closed, delay(LAST_OUTPUT_TIMEOUT_MS)]))
                    .then(() => {
                        const outcome = code === null ? `signal ${exitSignal}` : `code ${code}`;
                        reject(new Error(`Script exited with ${outcome}. Error output: ${errorOutput}`));
                    });
            });
        });
    } catch (err) {
        if (signal.aborted) {
            log('warn', 'TERMINATION_DETECTED', `${String(signal.reason)}. Stopping the script and everything it started.`);
            await stopScript();
        }
        throw err;
    } finally {
        untrack();
        clearInterval(heartbeat);
        signal.removeEventListener('abort', onAbort);
    }

    log('info', 'COMPLETED');
}

async function validate({script, execPath}: ScriptExec): Promise<void> {
    const stat = (target: string) => fs.stat(target).catch(() => undefined);

    const file = await stat(script.path);
    if (!file) throw new Error(`Script path does not exist: ${script.path}`);
    if (!file.isFile()) throw new Error(`Script path is not a file: ${script.path}`);
    if (!path.isAbsolute(script.path)) throw new Error(`Script path is not absolute: ${script.path}`);
    if (path.extname(script.path) !== '.sh') throw new Error(`Script path extension is not ".sh": ${script.path}`);

    const folder = await stat(execPath);
    if (!folder) throw new Error(`ExecPath does not exist: ${execPath}`);
    if (!folder.isDirectory()) throw new Error(`ExecPath is not a directory: ${execPath}`);
    if (!path.isAbsolute(execPath)) throw new Error(`ExecPath is not absolute: ${execPath}`);
    await assertDirectoryWritable(execPath);
}
