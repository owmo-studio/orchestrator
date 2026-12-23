import {POOLS, PRIORITIES, type Pool, type Priority} from './types';

type PerPool<T> = Record<Pool, T>;

// What a job tells the queue. It always describes the whole job, so a repeated or late report does no harm.
export interface JobReport {
    id: string;
    priority: Priority;
    submittedAt: string;
    // Tasks that could start now if they had a spot.
    waiting: PerPool<number>;
    // The workflows of the tasks that hold a spot.
    held: PerPool<Array<string>>;
    // Those of them that the server may not have created yet.
    starting: Array<string>;
    // Which queue the job last heard from, and how many spots it has received from it.
    queueStartedAt: number;
    received: PerPool<number>;
}

interface QueuedJob extends JobReport {
    sent: PerPool<number>;
}

export interface AllocatorState {
    jobs: Array<QueuedJob>;
}

export interface Spot {
    jobId: string;
    pool: Pool;
}

export function perPool<T>(value: (pool: Pool) => T): PerPool<T> {
    return Object.fromEntries(POOLS.map(pool => [pool, value(pool)])) as PerPool<T>;
}

// Decides which job gets the next free spot in each pool: highest priority first, then the one submitted first.
export class SpotAllocator {
    readonly #jobs: Map<string, QueuedJob>;

    constructor(
        readonly size: number,
        readonly queueStartedAt: number,
        state: AllocatorState = {jobs: []},
    ) {
        this.#jobs = new Map(state.jobs.map(job => [job.id, job]));
    }

    get state(): AllocatorState {
        return {jobs: [...this.#jobs.values()]};
    }

    get jobIds(): Array<string> {
        return [...this.#jobs.keys()];
    }

    listHeld(jobId: string): Array<string> {
        const job = this.#jobs.get(jobId);
        return job ? POOLS.flatMap(pool => job.held[pool]) : [];
    }

    // The ones that certainly existed, so one that can't be found has ended.
    listStarted(jobId: string): Array<string> {
        const starting = new Set(this.#jobs.get(jobId)?.starting);
        return this.listHeld(jobId).filter(id => !starting.has(id));
    }

    report(report: JobReport): void {
        const sent = this.#jobs.get(report.id)?.sent ?? perPool(() => 0);
        // Counts from an earlier queue mean nothing to this one.
        const received = report.queueStartedAt === this.queueStartedAt ? report.received : perPool(() => 0);
        this.#jobs.set(report.id, {...report, received, sent});
    }

    remove(jobId: string): void {
        this.#jobs.delete(jobId);
    }

    // Reserves the next spot. The caller must send it to the job.
    next(): Spot | undefined {
        for (const pool of POOLS) {
            if (this.countUsed(pool) >= this.size) continue;
            let first: QueuedJob | undefined;
            for (const job of this.#jobs.values()) {
                if (job.waiting[pool] > this.#onTheirWay(job, pool) && (!first || runsBefore(job, first))) first = job;
            }
            if (!first) continue;
            first.sent[pool]++;
            return {jobId: first.id, pool};
        }
        return undefined;
    }

    countUsed(pool: Pool): number {
        let used = 0;
        for (const job of this.#jobs.values()) used += job.held[pool].length + this.#onTheirWay(job, pool);
        return used;
    }

    #onTheirWay(job: QueuedJob, pool: Pool): number {
        return job.sent[pool] - job.received[pool];
    }
}

interface Order {
    id: string;
    priority: Priority;
    submittedAt: string;
}

export function runsBefore(a: Order, b: Order): boolean {
    return compareRunOrder(a, b) < 0;
}

export function compareRunOrder(a: Order, b: Order): number {
    return PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || compare(a.submittedAt, b.submittedAt) || compare(a.id, b.id);
}

function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}
