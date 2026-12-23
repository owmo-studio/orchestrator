import fs from 'fs';
import path from 'path';
import {styleText} from 'util';

// Such as "10:52:33  blue study: capture a frame 57 done in 32s".
export function withTime(text: string): string {
    return `${new Date().toLocaleTimeString('en-GB')}  ${text}`;
}

// Makes trouble stand out from the lines around it, by colour and by a word that also works without colour.
export function showTrouble(word: string, text: string): void {
    console.log(withTime(`${styleText(['bold', 'inverse', 'red'], ` ${word} `)} ${styleText('red', text)}`));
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

let terminalTitle = '';

// Names the terminal's tab until this process ends.
export function setTerminalTitle(title: string): void {
    terminalTitle = title;
    writeTitle(title);
    process.once('exit', () => writeTitle(''));
}

// Puts trouble in front of the title. Null when it's over.
export function showTroubleInTitle(text: string | null): void {
    writeTitle(text ? `${text} | ${terminalTitle}` : terminalTitle);
}

function writeTitle(text: string): void {
    if (process.stdout.isTTY) process.stdout.write(`\x1b]0;${text}\x07`);
}
