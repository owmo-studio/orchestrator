import {spawn} from 'child_process';
import {delay} from './helpers';
import {stopProcessTree} from './processGroup';
import {MAX_ERROR_LENGTH} from './text';

const LAST_OUTPUT_TIMEOUT_MS = 1000;

interface Options {
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
}

// Runs a program to its end, and stops everything it started. The error of one that fails has the end of its output.
export async function runCommand(program: string, args: Array<string>, {cwd, env, signal}: Options): Promise<string> {
    signal?.throwIfAborted();
    // It leads its own process group, so it can be stopped along with everything it starts.
    const child = spawn(program, args, {cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true});
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8').on('data', (data: string) => {
            output = (output + data).slice(-MAX_ERROR_LENGTH);
        });
    }
    let onAbort!: () => void;
    try {
        return await new Promise<string>((resolve, reject) => {
            onAbort = () => reject(signal?.reason);
            signal?.addEventListener('abort', onAbort, {once: true});
            child.on('error', reject);
            const closed = new Promise<void>(resolveClosed => child.on('close', () => resolveClosed()));
            child.on('exit', (code, exitSignal) => {
                // The last output can come after the end. A program that is left running would hold it open for good.
                void Promise.race([closed, delay(LAST_OUTPUT_TIMEOUT_MS)]).then(() => {
                    if (code === 0) resolve(output.trim());
                    else reject(new Error(`It ended with ${code === null ? `signal ${exitSignal}` : `code ${code}`}:\n${output.trim()}`));
                });
            });
        });
    } finally {
        signal?.removeEventListener('abort', onAbort);
        if (child.pid) await stopProcessTree(child.pid);
        child.stdout.destroy();
        child.stderr.destroy();
    }
}
