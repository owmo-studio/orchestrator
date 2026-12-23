import {ApplicationFailure} from '@temporalio/common';
import {Waiters} from '../common/waiters';
import {WORKER_BUSY} from '../constants';

// How long only the next queue is open, so that a slow server has time to hand over a task from it.
export const TURN_MS = 3000;
// The server can give the same count of waiting tasks for 5 seconds, so it may leave out a task handed back since then.
export const COUNT_AGE_MS = 6000;

// Says when a worker may ask the server for a task.
export interface Gate {
    isOpen: () => boolean;
    untilOpen: (signal: AbortSignal) => Promise<void>;
}

// One slot for several task queues, most important first. Temporal gives each queue its own slots, so without this a
// worker would run a task from every queue at once.
//
// A worker that has asked a queue for a task can't take the question back, and may get a task up to a minute later. So
// this opens one queue at a time where it can. A task that still arrives while another runs is handed back.
export class SharedSlot {
    readonly #changed = new Waiters();
    readonly #handedBackAt = new Map<string, number>();
    #open: ReadonlyArray<string> = [];
    #isRunning = false;
    // Goes up whenever a task starts or ends, so that an answer that comes too late is ignored.
    #turn = 0;

    constructor(
        readonly queues: ReadonlyArray<string>,
        readonly hasWaitingTasks: (queue: string) => Promise<boolean>,
    ) {}

    start(): void {
        if (this.queues.length > 0) void this.#openNext();
    }

    getGate(queue: string): Gate {
        const isOpen = () => this.#open.includes(queue);
        return {
            isOpen,
            untilOpen: async signal => {
                while (!isOpen()) {
                    signal.throwIfAborted();
                    await this.#changed.wait(signal);
                }
            },
        };
    }

    // Runs a task from one of the queues, or hands it back if another is running.
    async run<T>(queue: string, work: () => Promise<T>): Promise<T> {
        if (this.#isRunning) {
            this.#handedBackAt.set(queue, Date.now());
            throw ApplicationFailure.create({type: WORKER_BUSY, message: 'The worker was already running another task'});
        }
        this.#isRunning = true;
        this.#turn++;
        this.#setOpen([]);
        try {
            return await work();
        } finally {
            this.#isRunning = false;
            void this.#openNext();
        }
    }

    // Opens the most important queue with work, then all of them if nothing came.
    async #openNext(): Promise<void> {
        const turn = ++this.#turn;
        const next = await this.#findNext();
        if (turn !== this.#turn) return;
        this.#setOpen([next]);
        setTimeout(() => {
            if (turn === this.#turn) this.#setOpen(this.queues);
        }, TURN_MS).unref();
    }

    async #findNext(): Promise<string> {
        for (const queue of this.queues.slice(0, -1)) if (await this.#mayHaveTasks(queue)) return queue;
        return this.queues.at(-1)!;
    }

    async #mayHaveTasks(queue: string): Promise<boolean> {
        if (Date.now() - (this.#handedBackAt.get(queue) ?? -Infinity) < COUNT_AGE_MS) return true;
        return this.hasWaitingTasks(queue).catch(() => true);
    }

    #setOpen(queues: ReadonlyArray<string>): void {
        this.#open = queues;
        this.#changed.wake();
    }
}
