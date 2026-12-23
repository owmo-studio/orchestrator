// Lets any number of callers wait until something changes.
export class Waiters {
    readonly #waiting = new Set<() => void>();

    wake(): void {
        for (const resolve of [...this.#waiting]) resolve();
    }

    // Resolves at the next `wake`, or when the signal is aborted.
    wait(signal: AbortSignal): Promise<void> {
        if (signal.aborted) return Promise.resolve();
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
