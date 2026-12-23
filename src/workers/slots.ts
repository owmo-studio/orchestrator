import type {ActivitySlotInfo, CustomSlotSupplier, WorkerTuner} from '@temporalio/worker';
import {pause} from '../common/helpers';
import type {DriveWatch} from './driveWatch';

// Lets a worker run a number of tasks at once, and none while a drive is missing.
export class DriveSlots implements CustomSlotSupplier<ActivitySlotInfo> {
    readonly type = 'custom';
    #used = 0;
    #opensAt?: number;
    readonly #waiting = new Set<() => void>();

    constructor(
        readonly count: number,
        readonly drives: DriveWatch,
        readonly headStartMs = 0,
    ) {}

    // Temporal asks for a slot before it asks the server for a task.
    async reserveSlot(_context: unknown, signal: AbortSignal): Promise<object> {
        this.#opensAt ??= Date.now() + this.headStartMs;
        if (Date.now() < this.#opensAt) await pause(this.#opensAt - Date.now(), signal);
        for (;;) {
            await this.drives.untilReady(signal);
            if (this.#used < this.count) break;
            signal.throwIfAborted();
            await this.#untilFreed(signal);
        }
        this.#used++;
        return {};
    }

    tryReserveSlot(): object | null {
        if (Date.now() < (this.#opensAt ?? 0) || this.drives.missing || this.#used >= this.count) return null;
        this.#used++;
        return {};
    }

    markSlotUsed(): void {}

    releaseSlot(): void {
        this.#used--;
        for (const wake of [...this.#waiting]) wake();
    }

    #untilFreed(signal: AbortSignal): Promise<void> {
        return new Promise(resolve => {
            const done = () => {
                this.#waiting.delete(done);
                signal.removeEventListener('abort', done);
                resolve();
            };
            this.#waiting.add(done);
            signal.addEventListener('abort', done, {once: true});
        });
    }
}

export function createTuner(count: number, drives: DriveWatch, headStartMs?: number): WorkerTuner {
    const unused = {type: 'fixed-size', numSlots: 1} as const;
    return {
        activityTaskSlotSupplier: new DriveSlots(count, drives, headStartMs),
        workflowTaskSlotSupplier: unused,
        localActivityTaskSlotSupplier: unused,
        nexusTaskSlotSupplier: unused,
    };
}
