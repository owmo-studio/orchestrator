import type {JobSummary} from '../../../src/client';
import type {Api} from '../shared/api';
import {messageOf} from './api';
import {listKey, type JobData} from './tree';

const REFRESH_MS = 5000;
// A question that no worker answers takes ten seconds, and holds up the others.
const TRY_AGAIN_MS = 15_000;

export interface Wanted {
    job: JobSummary;
    // Which lists of tasks to load. Null means the ones outside every sequence.
    sequences: Array<number | null>;
    // Without this, only the latest frames are loaded, for the time left.
    needsDetails: boolean;
}

interface Loaded {
    data: JobData;
    detailsFor?: string;
    detailsAt: number;
    recentFor?: number;
    listsFor: Record<string, {version: string; at: number}>;
}

// Loads what the window shows about jobs, one question at a time. Each question makes a worker read a whole job again,
// and that worker may be rendering, so nothing is asked twice unless something changed.
export class JobLoader {
    #wanted: Array<Wanted> = [];
    readonly #loaded = new Map<string, Loaded>();
    #isBusy = false;
    #isStale = false;

    constructor(
        readonly api: Pick<Api, 'getJob' | 'listTasks' | 'getRecentFrames'>,
        readonly onChange: (data: Record<string, JobData>) => void,
        readonly now: () => number = Date.now,
    ) {}

    // Call this whenever the jobs, or what is open, changes.
    async load(wanted: Array<Wanted>): Promise<void> {
        this.#wanted = wanted;
        if (this.#isBusy) {
            this.#isStale = true;
            return;
        }
        this.#isBusy = true;
        try {
            do {
                this.#isStale = false;
                for (const item of this.#wanted) await this.#loadJob(item);
            } while (this.#isStale);
        } finally {
            this.#isBusy = false;
        }
    }

    // Makes the next load ask again, such as after a change.
    expire(): void {
        for (const loaded of this.#loaded.values()) {
            loaded.detailsAt = -Infinity;
            loaded.detailsFor = undefined;
        }
    }

    async #loadJob({job, sequences, needsDetails}: Wanted): Promise<void> {
        const loaded = this.#loaded.get(job.id) ?? {data: {lists: {}}, detailsAt: -Infinity, listsFor: {}};
        this.#loaded.set(job.id, loaded);
        const {data} = loaded;
        if (needsDetails) {
            const version = JSON.stringify(job);
            const isOld = this.now() - loaded.detailsAt >= (data.error ? TRY_AGAIN_MS : REFRESH_MS);
            // A finished job never changes again.
            if (loaded.detailsFor !== version || (isOld && (!job.finishedAt || data.error))) {
                try {
                    data.details = await this.api.getJob(job.id);
                    data.error = undefined;
                } catch (err) {
                    data.error = messageOf(err);
                }
                loaded.detailsFor = version;
                loaded.detailsAt = this.now();
                this.#publish();
            }
        }
        for (const sequence of data.details && !data.error ? sequences : []) {
            const key = listKey(sequence);
            const version = this.#describeList(data, sequence, job);
            const current = data.lists[key];
            const last = loaded.listsFor[key];
            if (last?.version === version && !(current?.error && this.now() - last.at >= TRY_AGAIN_MS)) continue;
            try {
                data.lists[key] = {list: await this.api.listTasks(job.id, sequence)};
            } catch (err) {
                data.lists[key] = {...current, error: messageOf(err)};
            }
            loaded.listsFor[key] = {version, at: this.now()};
            this.#publish();
        }
        if (job.frames.done > 0 && loaded.recentFor !== job.frames.done) {
            loaded.recentFor = job.frames.done;
            // It's only an estimate and a preview, so the window does without them.
            data.recent = await this.api.getRecentFrames(job.id, job.frames.done).catch(() => data.recent);
            this.#publish();
        }
    }

    // Changes whenever a list would.
    #describeList({details}: JobData, sequence: number | null, job: JobSummary): string {
        const {sequences, active, failing, definition} = details!;
        const own = [...active, ...failing].filter(task => task.sequence === sequence).map(({id, state, failures}) => [id, state, failures]);
        const summary =
            definition.sequence && sequence === null ? sequences.every(({status}) => status === 'done') : sequences.find(item => item.sequence === sequence);
        return JSON.stringify([own, summary, job.finishedAt]);
    }

    #publish(): void {
        this.onChange(Object.fromEntries([...this.#loaded].map(([id, {data}]) => [id, {...data, lists: {...data.lists}}])));
    }
}
