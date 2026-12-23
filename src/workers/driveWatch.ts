import {ApplicationFailure} from '@temporalio/common';
import {DriveNotAnswering, getDrive, isMounted} from '../common/drives';
import {withTime} from '../common/logging';
import {DRIVE_MISSING} from '../constants';

const CHECK_INTERVAL_MS = 2000;

// Watches the drive that this worker writes to. While it's missing, the worker takes no new work.
export class DriveWatch {
    static readonly current = new DriveWatch();
    readonly #waiting = new Set<() => void>();
    #drive: string | undefined;
    #isMissing = false;
    #timer: NodeJS.Timeout | undefined;

    constructor(readonly checkMounted: (drive: string) => Promise<boolean> = isMounted) {}

    // The drive the worker is waiting for.
    get missing(): string | undefined {
        return this.#isMissing ? this.#drive : undefined;
    }

    // Watches the drive of this path until `stop`.
    async start(outputRoot: string): Promise<void> {
        this.#drive = getDrive(outputRoot);
        await this.#check();
    }

    stop(): void {
        this.#drive = undefined;
        clearTimeout(this.#timer);
        this.#isMissing = false;
        this.#resume();
    }

    // Hands a task back, without using up a run, if the drive it writes to is missing. A job can write to another
    // drive than this worker's own. Then only that task waits, because other jobs may not need that drive.
    async require(outputPath: string): Promise<void> {
        const drive = getDrive(outputPath);
        if (drive && !(await this.checkMounted(drive))) this.#handBack(drive, 'is not connected to this machine');
    }

    // For work that writes to the drive while it runs. If the drive goes away and that makes the work fail,
    // the task is handed back too.
    async guard<T>(outputPath: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
        await this.require(outputPath);
        try {
            return await work();
        } catch (err) {
            if (signal.aborted) throw err;
            if (err instanceof DriveNotAnswering) this.#handBack(getDrive(outputPath) ?? outputPath, "doesn't answer");
            await this.require(outputPath);
            throw err;
        }
    }

    // Resolves once this worker's drive isn't missing.
    async untilReady(signal: AbortSignal): Promise<void> {
        while (this.#isMissing) {
            signal.throwIfAborted();
            await new Promise<void>(resolve => {
                const done = () => {
                    this.#waiting.delete(done);
                    signal.removeEventListener('abort', done);
                    resolve();
                };
                this.#waiting.add(done);
                signal.addEventListener('abort', done, {once: true});
            });
        }
        signal.throwIfAborted();
    }

    #handBack(drive: string, reason: string): never {
        // Stops the next task from being taken before the regular check notices.
        if (drive === this.#drive) this.#setMissing(true);
        throw ApplicationFailure.create({type: DRIVE_MISSING, message: `${drive} ${reason}`});
    }

    async #check(): Promise<void> {
        const drive = this.#drive;
        if (!drive) return;
        const isMissing = !(await this.checkMounted(drive));
        // It may have been stopped in the meantime.
        if (drive !== this.#drive) return;
        this.#setMissing(isMissing);
        this.#timer = setTimeout(() => void this.#check(), CHECK_INTERVAL_MS);
        this.#timer.unref();
    }

    #setMissing(isMissing: boolean): void {
        if (isMissing === this.#isMissing) return;
        this.#isMissing = isMissing;
        if (isMissing) return console.warn(withTime(`Waiting for drive ${this.#drive}. This worker takes no new work until it's connected.`));
        console.log(withTime(`Drive ${this.#drive} is back. Taking work again.`));
        this.#resume();
    }

    #resume(): void {
        for (const resume of [...this.#waiting]) resume();
    }
}
