import {messageOf} from './api';

export interface Polled<T> {
    // The last known answer. It stays while a newer one is on its way, or when that fails.
    value?: T;
    error?: string;
    isAsking: boolean;
    // When the last known answer came.
    answeredAt?: number;
}

// Asks the same question again and again while it's on, one at a time, so a slow server never gets a pile of them.
export class Poller<T> {
    #state: Polled<T> = {isAsking: false};
    readonly #listeners = new Set<() => void>();
    #timer: ReturnType<typeof setTimeout> | undefined;
    #isOn = false;
    #askAgain = false;

    constructor(
        readonly ask: () => Promise<T>,
        readonly interval: number,
    ) {}

    readonly getState = (): Polled<T> => this.#state;

    readonly subscribe = (listener: () => void): (() => void) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    };

    // Asks right away, unless an answer is already on its way.
    start(): void {
        this.#isOn = true;
        if (!this.#state.isAsking) void this.#poll();
    }

    // An answer that is on its way still counts, so it's there the next time.
    stop(): void {
        this.#isOn = false;
        clearTimeout(this.#timer);
    }

    // Also asks when it's off. An answer on its way may be from before a change, so this asks once more after it.
    refresh(): void {
        if (this.#state.isAsking) this.#askAgain = true;
        else void this.#poll();
    }

    async #poll(): Promise<void> {
        clearTimeout(this.#timer);
        this.#askAgain = false;
        this.#set({...this.#state, isAsking: true});
        try {
            this.#set({value: await this.ask(), answeredAt: Date.now(), isAsking: false});
        } catch (err) {
            this.#set({...this.#state, error: messageOf(err), isAsking: false});
        }
        if (this.#askAgain) void this.#poll();
        else if (this.#isOn) this.#timer = setTimeout(() => void this.#poll(), this.interval);
    }

    #set(state: Polled<T>): void {
        this.#state = state;
        for (const listener of this.#listeners) listener();
    }
}
