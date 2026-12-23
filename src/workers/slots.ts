import type {ActivitySlotInfo, CustomSlotSupplier, WorkerTuner} from '@temporalio/worker';
import {Waiters} from '../common/waiters';
import type {DriveWatch} from './driveWatch';
import type {Gate} from './sharedSlot';

// Lets a worker run a number of tasks at once, and none while a drive is missing or its gate is closed.
export class DriveSlots implements CustomSlotSupplier<ActivitySlotInfo> {
    readonly type = 'custom';
    #used = 0;
    readonly #freed = new Waiters();

    constructor(
        readonly count: number,
        readonly drives: DriveWatch,
        readonly gate?: Gate,
    ) {}

    // Temporal asks for a slot before it asks the server for a task.
    async reserveSlot(_context: unknown, signal: AbortSignal): Promise<object> {
        signal.throwIfAborted();
        while (!this.#isFree()) {
            await this.drives.untilReady(signal);
            await this.gate?.untilOpen(signal);
            if (this.#used >= this.count) await this.#freed.wait(signal);
            signal.throwIfAborted();
        }
        this.#used++;
        return {};
    }

    tryReserveSlot(): object | null {
        if (!this.#isFree()) return null;
        this.#used++;
        return {};
    }

    markSlotUsed(): void {}

    releaseSlot(): void {
        this.#used--;
        this.#freed.wake();
    }

    #isFree(): boolean {
        return !this.drives.missing && this.#used < this.count && (this.gate?.isOpen() ?? true);
    }
}

export function createTuner(count: number, drives: DriveWatch, gate?: Gate): WorkerTuner {
    const unused = {type: 'fixed-size', numSlots: 1} as const;
    return {
        activityTaskSlotSupplier: new DriveSlots(count, drives, gate),
        workflowTaskSlotSupplier: unused,
        localActivityTaskSlotSupplier: unused,
        nexusTaskSlotSupplier: unused,
    };
}
