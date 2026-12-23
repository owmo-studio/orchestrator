import fs from 'fs';
import path from 'path';
import * as activity from '@temporalio/activity';
import {callDrive, requireDrive} from '../common/drives';
import {assertDirectoryWritable, delay} from '../common/helpers';
import {stopProcessTree} from '../common/processGroup';
import {MAX_ERROR_LENGTH} from '../common/text';
import type {ScriptExec, TaskOrigin} from '../interfaces';
import type {TaskResult} from '../jobs/types';
import {runTask} from '../workers/runningTasks';
import type {TaskLog} from '../workers/taskLog';
import {WorkerRun} from '../workers/workerRun';
import {spawn} from 'child_process';

const HEARTBEAT_INTERVAL_MS = 2000;
// How long to wait for the last output of a script that failed.
const LAST_OUTPUT_TIMEOUT_MS = 1000;

export async function executeScript(params: ScriptExec, origin: TaskOrigin): Promise<TaskResult> {
    const label = `script ${params.name}${params.label && ` for ${params.label}`}`;
    return runTask({...origin, label}, async (signal, {log}) => {
        await requireDrive(params.execPath);
        await callDrive(() => assertDirectoryWritable(params.execPath));
        signal.throwIfAborted();
        const directory = WorkerRun.current.makeScriptDirectory();
        try {
            await run(params, directory, signal, log);
        } finally {
            fs.rmSync(directory, {recursive: true, force: true});
        }
    });
}

async function run({name, text, args, variables, execPath}: ScriptExec, directory: string, signal: AbortSignal, log: TaskLog): Promise<void> {
    const context = activity.Context.current();
    const scriptPath = path.join(directory, path.basename(name));
    const tempPath = path.join(directory, 'temp');
    fs.writeFileSync(scriptPath, text);
    fs.mkdirSync(tempPath);

    // The script leads its own process group, so it can be stopped along with everything it starts.
    // It gets no input, because a program in a background group is suspended when it reads the terminal.
    // With -e, it stops at the first command that fails.
    const script = spawn('bash', ['-e', scriptPath, ...args], {
        cwd: tempPath,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: {...process.env, ...variables, EXEC_DIR: execPath, TEMP_DIR: tempPath, ...WorkerRun.current.scriptEnvironment},
    });

    // The end usually holds the cause.
    let errorOutput = '';
    script.stdout.setEncoding('utf8').on('data', (data: string) => log.progress(data));
    script.stderr.setEncoding('utf8').on('data', (data: string) => {
        errorOutput = (errorOutput + data).slice(-MAX_ERROR_LENGTH);
        log.progress(data);
    });

    const {pid} = script;

    // Another run could start as soon as this one ends, so wait until nothing is left.
    async function stopScript() {
        if (!pid) return;
        try {
            await stopProcessTree(pid);
        } catch (err) {
            log.write(`could not be stopped fully: ${String(err)}`);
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
        if (signal.aborted) await stopScript();
        throw err;
    } finally {
        untrack();
        clearInterval(heartbeat);
        signal.removeEventListener('abort', onAbort);
    }
}
