import fs from 'fs';
import path from 'path';

// Such as "10:52:33  blue study: capture a frame 57 done in 32s".
export function withTime(text: string): string {
    return `${new Date().toLocaleTimeString('en-GB')}  ${text}`;
}

interface ProcessLogParams {
    event: string;
    data?: object;
}

export function logProcessEvent(params: ProcessLogParams): void {
    const logDir = path.resolve(process.cwd(), 'logs');
    const logPath = path.join(logDir, 'process-events.jsonl');
    const entry = JSON.stringify({
        ts: new Date().toISOString(),
        pid: process.pid,
        event: params.event,
        data: params.data ?? {},
    });

    try {
        fs.mkdirSync(logDir, {recursive: true});
        fs.appendFileSync(logPath, `${entry}\n`);
    } catch (err) {
        console.error('Failed to write process event log:', err);
    }
}

// Writing to a terminal that was closed is an error, which would end the process before it can clean up.
export function ignoreClosedTerminal(): void {
    for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
}

// `summary` is shown again after each clear.
export function createTerminalAutoClear(params: {workerLabel: string; summary: string; intervalMs?: number}): (() => void) | null {
    if (!process.stdout.isTTY) return null;

    const intervalMs = params.intervalMs ?? 15 * 60 * 1000;
    const intervalId = setInterval(() => {
        process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
        console.log(`${params.summary}\n\n${withTime('Cleared the screen.')}`);
        logProcessEvent({
            event: 'terminal.auto_cleared',
            data: {workerLabel: params.workerLabel, intervalMs},
        });
    }, intervalMs);

    return () => clearInterval(intervalId);
}

// Names the terminal's tab until this process ends.
export function setTerminalTitle(title: string): void {
    if (!process.stdout.isTTY) return;
    const write = (text: string) => process.stdout.write(`\x1b]0;${text}\x07`);
    write(title);
    process.once('exit', () => write(''));
}
