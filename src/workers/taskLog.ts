import {ApplicationFailure, CancelledFailure} from '@temporalio/common';
import {DriveUnavailable} from '../common/drives';
import {getEnvironment} from '../common/environment';
import {showTrouble, showTroubleInTitle, withTime} from '../common/logging';
import {formatDuration, splitLines} from '../common/text';
import {WORKER_STOPPED} from '../constants';
import type {TaskOrigin} from '../interfaces';
import {getRetryWait} from '../jobs/plan';

const PROGRESS_INTERVAL_MS = 60 * 1000;
const REMINDER_INTERVAL_MS = 5 * 60 * 1000;
const MAX_LINE_LENGTH = 200;
// The first says what failed, and the last ones usually why.
const MAX_ERROR_LINES = 5;
const MAX_PROBLEMS = 3;
// Lines up with the text after the time.
const NEW_LINE = `\n${' '.repeat(10)}`;

// Shows what happens to one task in this worker's terminal, in as few lines as possible. None of it is sent to Temporal.
export class TaskLog {
    readonly #startedAt = Date.now();
    readonly #subject: string;
    readonly #run: number;
    readonly #problems = new Set<string>();
    readonly #timer: NodeJS.Timeout;
    #latest?: string;
    #reminder?: NodeJS.Timeout;

    constructor(label: string, {jobName, run}: TaskOrigin) {
        this.#subject = `${jobName}: ${label}`;
        this.#run = run;
        this.#timer = setInterval(() => this.#showLatest(), PROGRESS_INTERVAL_MS);
        this.#timer.unref();
    }

    write(text: string): void {
        console.log(withTime(`${this.#subject} ${text}`));
    }

    started(): void {
        this.write(this.#run > 1 ? `started, run ${this.#run}` : 'started');
    }

    finished(): void {
        this.write(`done in ${this.#elapsed}`);
    }

    failed(err: unknown, isStopped: boolean): void {
        const type = err instanceof ApplicationFailure ? err.type : undefined;
        const message = err instanceof Error ? err.message : String(err);
        if (type === WORKER_STOPPED) return this.write('stopped and handed back');
        if (isStopped || err instanceof CancelledFailure) return this.write('cancelled');
        const next = `Tries again in ${formatDuration(getRetryWait(this.#run))}, or at once with "npm run ${getEnvironment() === 'test' ? 'retry:test' : 'retry'}".`;
        showTrouble(
            err instanceof DriveUnavailable ? 'DRIVE MISSING' : 'FAILED',
            [`${this.#subject}, after ${this.#elapsed}`, ...describeError(message), next].join(NEW_LINE),
        );
    }

    // A finished file that can't be saved holds up the worker, so this repeats it until the folder is back, which is null.
    waitingToSave(missing: string | null): void {
        this.#stopReminding();
        if (!missing) return this.write('can be saved now, because its folder is back');
        const remind = () => {
            const reason = `${this.#subject} is rendered, but ${missing} can't be reached`;
            showTrouble("CAN'T SAVE", [reason, 'Connect it to save the frame. This worker renders nothing else until then.'].join(NEW_LINE));
        };
        remind();
        showTroubleInTitle(`CAN'T SAVE to ${missing}`);
        this.#reminder = setInterval(remind, REMINDER_INTERVAL_MS);
        this.#reminder.unref();
    }

    // Artwork and scripts can print many lines a second, so only the latest shows, once a minute.
    progress(output: string): void {
        this.#latest = splitLines(output).at(-1) ?? this.#latest;
    }

    // Something that went wrong in the artwork without failing the frame, such as an image that's missing.
    problem(text: string): void {
        const line = cut(splitLines(text)[0] ?? '');
        if (this.#problems.size >= MAX_PROBLEMS || this.#problems.has(line)) return;
        this.#problems.add(line);
        this.write(`reported an error: ${line}`);
    }

    close(): void {
        clearInterval(this.#timer);
        this.#stopReminding();
    }

    #stopReminding(): void {
        if (!this.#reminder) return;
        clearInterval(this.#reminder);
        this.#reminder = undefined;
        showTroubleInTitle(null);
    }

    get #elapsed(): string {
        return formatDuration(Date.now() - this.#startedAt);
    }

    #showLatest(): void {
        if (this.#latest) this.write(`after ${this.#elapsed}: ${cut(this.#latest)}`);
        this.#latest = undefined;
    }
}

function describeError(message: string): Array<string> {
    const lines = splitLines(message);
    const shown = lines.length > MAX_ERROR_LINES ? [lines[0], ...lines.slice(1 - MAX_ERROR_LINES)] : lines;
    return shown.map(cut);
}

function cut(line: string): string {
    return line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH - 1)}…` : line;
}
