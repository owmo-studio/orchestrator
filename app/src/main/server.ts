import {Orchestrator, type JobSummary, type WorkerStatus} from '../../../src/client';

// These only read the server's own lists, so they need no worker and are quick unless the server is gone.
const LIST_TIMEOUT_MS = 10_000;

// The connection to one Temporal server. It opens when first needed, and Temporal's client reopens it after a disconnect.
export class Server {
    #opening: Promise<Orchestrator> | undefined;

    constructor(readonly address: string) {}

    open(): Promise<Orchestrator> {
        // A failed attempt is forgotten, so the next question tries again.
        return (this.#opening ??= Orchestrator.connect(this.address).catch(err => {
            this.#opening = undefined;
            throw err;
        }));
    }

    listJobs(finished: boolean): Promise<Array<JobSummary>> {
        return this.#list(orchestrator => orchestrator.listJobs({finished}));
    }

    listWorkers(): Promise<Array<WorkerStatus>> {
        return this.#list(orchestrator => orchestrator.listWorkers());
    }

    async close(): Promise<void> {
        const orchestrator = await this.#opening?.catch(() => undefined);
        await orchestrator?.close();
    }

    async #list<T>(ask: (orchestrator: Orchestrator) => Promise<T>): Promise<T> {
        const orchestrator = await this.open();
        try {
            return await orchestrator.client.withDeadline(Date.now() + LIST_TIMEOUT_MS, () => ask(orchestrator));
        } catch (err) {
            throw new Error(`Could not reach the Temporal server at ${this.address}`, {cause: err});
        }
    }
}
