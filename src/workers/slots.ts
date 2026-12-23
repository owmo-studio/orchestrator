import type {ActivitySlotInfo, CustomSlotSupplier, WorkerTuner} from '@temporalio/worker';
import {Waiters} from '../common/waiters';
import type {Gate} from './sharedSlot';

// Lets a worker run one task at a time, and none while its gate is closed.
export class GatedSlot implements CustomSlotSupplier<ActivitySlotInfo> {
    readonly type = 'custom';
    #isUsed = false;
    readonly #freed = new Waiters();

    constructor(readonly gate: Gate) {}

    // Temporal asks for a slot before it asks the server for a task.
    async reserveSlot(_context: unknown, signal: AbortSignal): Promise<object> {
        signal.throwIfAborted();
        while (!this.#isFree()) {
            await this.gate.untilOpen(signal);
            if (this.#isUsed) await this.#freed.wait(signal);
            signal.throwIfAborted();
        }
        this.#isUsed = true;
        return {};
    }

    tryReserveSlot(): object | null {
        if (!this.#isFree()) return null;
        this.#isUsed = true;
        return {};
    }

    markSlotUsed(): void {}

    releaseSlot(): void {
        this.#isUsed = false;
        this.#freed.wake();
    }

    #isFree(): boolean {
        return !this.#isUsed && this.gate.isOpen();
    }
}

export function createTuner(gate: Gate): WorkerTuner {
    const unused = {type: 'fixed-size', numSlots: 1} as const;
    return {
        activityTaskSlotSupplier: new GatedSlot(gate),
        workflowTaskSlotSupplier: unused,
        localActivityTaskSlotSupplier: unused,
        nexusTaskSlotSupplier: unused,
    };
}
