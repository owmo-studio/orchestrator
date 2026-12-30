import type {JobDetails, JobSummary} from '../../../src/client';
import type {Api} from '../shared/api';
import {messageOf} from './api';
import {describeLayout, FrameList} from './frameList';
import {isUniform} from './strip';
import {listKey, type JobData} from './tree';

const REFRESH_MS = 5000;
// A closed job only needs the place of its frames, and there may be many of those.
const REFRESH_CLOSED_MS = 15_000;
// A question that no worker answers takes ten seconds, and holds up the others.
const TRY_AGAIN_MS = 15_000;
// The rest of a long list waits for the next round, so other jobs get their turn.
const MAX_REQUESTS = 20;

export interface Wanted {
    job: JobSummary;
    // Which lists of tasks to load, and which of their chunks are open. Null means the tasks outside every sequence.
    lists: Array<{sequence: number | null; open: Array<number>}>;
    needsDetails: boolean;
    // Loads the newest image, for the side panel.
    needsImage: boolean;
    // Loads when a finished job started. There can be many of those, so everything else goes first.
    needsStart: boolean;
    // Loads the state of every frame, for the strips of the job and its sequences.
    needsPlaces: boolean;
    // What workers run of it now. A closed job is only loaded again when this or its counts change.
    running: string;
}

interface Loaded {
    data: JobData;
    detailsFor?: string;
    detailsAt: number;
    imageFor?: number;
    lists: Record<string, FrameList>;
    listFailedAt: Record<string, number>;
}

// Loads what the window shows about jobs, one question at a time. Each question makes a worker read a whole job again,
// and that worker may be rendering, so nothing is asked twice unless something changed.
export class JobLoader {
    #wanted: Array<Wanted> = [];
    readonly #loaded = new Map<string, Loaded>();
    #isBusy = false;
    #isStale = false;
    #startFailedAt = -Infinity;

    constructor(
        readonly api: Pick<Api, 'getJob' | 'listTasks' | 'getLatestImage' | 'getStart'>,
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
                for (const {job, needsStart} of this.#wanted) {
                    // What was asked for meanwhile is more urgent.
                    if (this.#isStale) break;
                    if (needsStart) await this.#loadStart(job.id);
                }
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

    // It never changes, so it's asked once. When one gets no answer, the others wouldn't either.
    async #loadStart(id: string): Promise<void> {
        const {data} = this.#find(id);
        if (data.startedAt !== undefined || this.now() - this.#startFailedAt < TRY_AGAIN_MS) return;
        try {
            data.startedAt = await this.api.getStart(id);
            this.#publish();
        } catch {
            this.#startFailedAt = this.now();
        }
    }

    #find(id: string): Loaded {
        const loaded = this.#loaded.get(id) ?? {data: {lists: {}}, detailsAt: -Infinity, lists: {}, listFailedAt: {}};
        this.#loaded.set(id, loaded);
        return loaded;
    }

    async #loadJob({job, lists, needsDetails, needsImage, needsPlaces, running}: Wanted): Promise<void> {
        const loaded = this.#find(job.id);
        const {data} = loaded;
        if (needsDetails || needsPlaces) {
            const version = JSON.stringify([job, running]);
            const age = this.now() - loaded.detailsAt;
            const isChanged = loaded.detailsFor !== version;
            const isOld = age >= (data.error ? TRY_AGAIN_MS : REFRESH_MS);
            // A finished job never changes again.
            const isDue = isChanged || (isOld && (!job.finishedAt || data.error));
            if (needsDetails ? isDue : isChanged && age >= REFRESH_CLOSED_MS) {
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
        if (data.details && !data.error) {
            const closed = needsPlaces ? data.details.sequences.filter(({frames}) => !isUniform(frames)).map(({sequence}) => ({sequence, open: null})) : [];
            const all = [...lists, ...closed.filter(({sequence}) => !lists.some(list => list.sequence === sequence))];
            for (const {sequence, open} of all) await this.#loadList(loaded, data.details, sequence, open);
        }
        if (needsImage && job.frames.done > 0 && loaded.imageFor !== job.frames.done) {
            loaded.imageFor = job.frames.done;
            // It's only a preview, so the window does without.
            data.latestImage = await this.api.getLatestImage(job.id, job.frames.done).catch(() => data.latestImage);
            this.#publish();
        }
    }

    async #loadList(loaded: Loaded, details: JobDetails, sequence: number | null, open: Array<number> | null): Promise<void> {
        const key = listKey(sequence);
        const {lists} = loaded.data;
        if (this.now() - (loaded.listFailedAt[key] ?? -Infinity) < TRY_AGAIN_MS) return;
        const list = (loaded.lists[key] ??= new FrameList(describeLayout(details.definition, sequence)));
        const isAll = !details.definition.sequence;
        const live = [...details.active, ...details.failing].filter(task => isAll || task.sequence === sequence);
        list.update(details.sequences.find(item => item.sequence === sequence)?.frames, live, open);
        const publish = (error?: string) => {
            lists[key] = {view: list.getView(), error};
            this.#publish();
        };
        // What is known without asking shows right away.
        publish(lists[key]?.error);
        try {
            for (let i = 0; i < MAX_REQUESTS; i++) {
                const request = list.next();
                if (!request) break;
                const page = await this.api.listTasks(details.id, {...request, ...(sequence !== null && {sequence})});
                list.add(request, page.tasks, page.total);
                publish();
            }
            delete loaded.listFailedAt[key];
            if (lists[key].error) publish();
        } catch (err) {
            loaded.listFailedAt[key] = this.now();
            publish(messageOf(err));
        }
    }

    #publish(): void {
        this.onChange(Object.fromEntries([...this.#loaded].map(([id, {data}]) => [id, {...data, lists: {...data.lists}}])));
    }
}
