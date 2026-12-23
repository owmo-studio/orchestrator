import {ApplicationFailure, CancelledFailure} from '@temporalio/common';
import {withTime} from '../common/logging';
import {formatDuration, splitLines} from '../common/text';
import {DRIVE_MISSING, MAX_RUNS, WORKER_STOPPED} from '../constants';
import type {TaskOrigin} from '../interfaces';

const PROGRESS_INTERVAL_MS = 60 * 1000;
const MAX_LINE_LENGTH = 200;
// The first says what failed, and the last ones usually why.
const MAX_ERROR_LINES = 5;
const MAX_PROBLEMS = 3;

// Shows what happens to one task in this worker's terminal, in as few lines as possible. None of it is sent to Temporal.
export class TaskLog {
    readonly #startedAt = Date.now();
    readonly #subject: string;
    readonly #run: number;
    readonly #problems = new Set<string>();
    readonly #timer: NodeJS.Timeout;
    #latest?: string;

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
        this.write(this.#run > 1 ? `started, run ${this.#run} of ${MAX_RUNS}` : 'started');
    }

    finished(): void {
        this.write(`done in ${this.#elapsed}`);
    }

    failed(err: unknown, isStopped: boolean): void {
        const type = err instanceof ApplicationFailure ? err.type : undefined;
        const message = err instanceof Error ? err.message : String(err);
        if (type === WORKER_STOPPED) this.write('stopped and handed back');
        else if (type === DRIVE_MISSING) this.write(`handed back, because ${message}`);
        else if (isStopped || err instanceof CancelledFailure) this.write('cancelled');
        else this.write(`failed after ${this.#elapsed}, run ${this.#run} of ${MAX_RUNS}: ${describeError(message)}`);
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
    }

    get #elapsed(): string {
        return formatDuration(Date.now() - this.#startedAt);
    }

    #showLatest(): void {
        if (this.#latest) this.write(`after ${this.#elapsed}: ${cut(this.#latest)}`);
        this.#latest = undefined;
    }
}

function describeError(message: string): string {
    const lines = splitLines(message);
    const shown = lines.length > MAX_ERROR_LINES ? [lines[0], ...lines.slice(1 - MAX_ERROR_LINES)] : lines;
    return shown.map(cut).join('\n            ');
}

function cut(line: string): string {
    return line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH - 1)}…` : line;
}
