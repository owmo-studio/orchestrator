import type {FrameCounts, JobDefinition, Task, TaskState} from '../../../src/client';

// More rows than this at once are hard to look through, so longer lists are split into chunks of this many frames.
// A chunk is always the same frames, whatever happens to them.
export const CHUNK_SIZE = 100;
// Fits well within the 2 MB that Temporal allows for one answer.
const MAX_TASKS_PER_REQUEST = 2000;
// Beyond this, a chunk only shows its progress once it's opened.
const MAX_SCANNED_FRAMES = 50_000;

// Where things are in a list of tasks: some of their own first, then the ones of each frame, then some of their own again.
export interface Layout {
    head: number;
    frames: Array<number>;
    tasksPerFrame: number;
    // Which of a frame's tasks renders it.
    renderStep: number;
    // More than its frames when they belong to sequences, which have lists of their own.
    body: number;
    tail: number;
}

export interface Chunk {
    // One for each frame, for the frame as a whole.
    states: Array<TaskState>;
    done: number;
    skipped: number;
    // Left out when nothing in it can change any more and nobody looks at it.
    tasks?: Array<Task>;
}

// What the window shows of one list.
export interface FrameView {
    layout: Layout;
    head: Array<Task>;
    tail: Array<Task>;
    // Empty where nothing was loaded.
    chunks: ReadonlyArray<Chunk | undefined>;
    // The state of every frame in a chunk that wasn't loaded. Undefined when that isn't known.
    rest: TaskState | undefined;
    // Whether the place of the finished frames is known. A few may still be missing right after something changed.
    isKnown: boolean;
}

export interface Request {
    offset: number;
    limit: number;
}

// The tasks of one sequence, or of the job itself when it's null. A job of stills has only those.
export function describeLayout({sequence: settings, seeds, scripts}: JobDefinition, sequence: number | null): Layout {
    const count = (set: {pre?: Array<unknown>; post?: Array<unknown>} | undefined) => ({pre: set?.pre?.length ?? 0, post: set?.post?.length ?? 0});
    const [work, own, frame] = [count(scripts?.work), count(scripts?.sequence), count(scripts?.frame)];
    const frames = settings ? expandFrames(settings.frames) : seeds.map((_, i) => i + 1);
    const tasksPerFrame = frame.pre + 1 + frame.post;
    const body = frames.length * tasksPerFrame;
    const common = {tasksPerFrame, renderStep: frame.pre};
    if (!settings) return {...common, head: 1 + work.pre, frames, body, tail: work.post};
    const head = (settings.perSeedDirectory ? 1 : 0) + own.pre;
    if (sequence !== null) return {...common, head, frames, body, tail: own.post};
    return {...common, head: 1 + work.pre, frames: [], body: seeds.length * (head + body + own.post), tail: work.post};
}

// Reads ranges such as "0-99" or "1,5,10-20". A frame in more than one of them counts once.
export function expandFrames(text: string): Array<number> {
    const frames = new Set<number>();
    for (const range of text.split(',')) {
        const [start, end = start] = range.split('-').map(Number);
        for (let frame = start; frame <= end; frame++) frames.add(frame);
    }
    return [...frames];
}

// Knows which part of a list to ask for next. Each question makes a worker read the whole job again, so this only asks for what
// changed, and for what is needed to know how far every chunk is.
export class FrameList {
    #head: Array<Task> = [];
    #tail: Array<Task> = [];
    readonly #chunks: Array<Chunk | undefined>;
    readonly #indexes: Map<number, number>;
    #live = new Map<string, Task>();
    #open: ReadonlySet<number> = new Set();
    #counts: FrameCounts | undefined;
    readonly #outdated = new Set<number>();
    // Chunks that were read since the counts last changed.
    readonly #scanned = new Set<number>();
    #hasEnds = false;
    #needsHead: boolean;
    #needsTail: boolean;

    constructor(readonly layout: Layout) {
        this.#chunks = Array.from({length: Math.ceil(layout.frames.length / CHUNK_SIZE)});
        this.#indexes = new Map(layout.frames.map((frame, index) => [frame, index]));
        this.#needsHead = layout.head > 0;
        this.#needsTail = layout.tail > 0;
    }

    // `live` has every task that was handed out or that fails. They are known without reading the list.
    // `open` is null when the list itself is closed, and only the state of its frames is needed.
    update(counts: FrameCounts | undefined, live: Array<Task>, open: Iterable<number> | null): void {
        this.#hasEnds = open !== null;
        const current = new Map(live.map(task => [task.id, task]));
        for (const [id, task] of this.#live) {
            if (current.has(id)) continue;
            if (task.frame === null) this.#readEnds();
            else {
                const index = this.#indexes.get(task.frame)!;
                const state = this.#chunks[toChunk(index)]?.states[index % CHUNK_SIZE];
                if (!isOver(state)) this.#outdated.add(toChunk(index));
            }
        }
        this.#live = current;
        if (JSON.stringify(counts) !== JSON.stringify(this.#counts)) this.#scanned.clear();
        if (counts?.skipped !== this.#counts?.skipped) this.#readEnds();
        this.#counts = counts;
        // A single chunk isn't shown as one, so its frames are always in view.
        this.#open = new Set(open && this.#chunks.length === 1 ? [0] : open);
        for (const [i, chunk] of this.#chunks.entries()) if (chunk && isFinal(chunk) && !this.#open.has(i)) chunk.tasks = undefined;
    }

    next(): Request | undefined {
        const {head, body, tail, tasksPerFrame} = this.layout;
        if (this.#hasEnds && this.#needsHead) return {offset: 0, limit: head};
        if (this.#hasEnds && this.#needsTail) return {offset: head + body, limit: tail};
        const wanted = [...new Set([...this.#outdated, ...[...this.#open].filter(i => i < this.#chunks.length && !this.#chunks[i]?.tasks)])];
        const missing = this.#countMissing();
        const unread = wanted.length > 0 || missing === 0 ? [] : this.#listUnread();
        const [first, ...others] = (wanted.length > 0 ? wanted : unread).sort((a, b) => a - b);
        if (first === undefined) return undefined;
        const perChunk = CHUNK_SIZE * tasksPerFrame;
        // Frames mostly run in order, so what is missing is probably right here.
        const most = Math.min(Math.floor(MAX_TASKS_PER_REQUEST / perChunk), wanted.length > 0 ? Infinity : Math.ceil(missing / CHUNK_SIZE) + 1);
        let length = 1;
        while (length < most && others[length - 1] === first + length) length++;
        return {offset: head + first * perChunk, limit: Math.min(length * perChunk, head + body - (head + first * perChunk))};
    }

    add({offset}: Request, tasks: Array<Task>, total: number): void {
        const {head, body, tail, tasksPerFrame} = this.layout;
        if (total !== head + body + tail) throw new Error('This job has other tasks than expected. Update the app');
        if (offset === 0 && this.#needsHead) {
            this.#head = tasks;
            this.#needsHead = false;
        } else if (offset === head + body) {
            this.#tail = tasks;
            this.#needsTail = false;
        } else {
            const perChunk = CHUNK_SIZE * tasksPerFrame;
            const first = (offset - head) / perChunk;
            for (let i = 0; i * perChunk < tasks.length; i++) {
                this.#chunks[first + i] = this.#readChunk(tasks.slice(i * perChunk, (i + 1) * perChunk), this.#open.has(first + i));
                this.#outdated.delete(first + i);
                this.#scanned.add(first + i);
            }
        }
    }

    getView(): FrameView {
        const rest = this.#getRest();
        const isTooLong = this.layout.frames.length > MAX_SCANNED_FRAMES;
        const isKnown = rest !== undefined || (!isTooLong && this.#chunks.some(Boolean));
        return {layout: this.layout, head: this.#head, tail: this.#tail, chunks: [...this.#chunks], rest, isKnown};
    }

    #readEnds(): void {
        this.#needsHead = this.layout.head > 0;
        this.#needsTail = this.layout.tail > 0;
    }

    #readChunk(tasks: Array<Task>, isOpen: boolean): Chunk {
        const {tasksPerFrame, renderStep} = this.layout;
        const states: Array<TaskState> = [];
        for (let i = 0; i < tasks.length; i += tasksPerFrame) states.push(getFrameState(tasks.slice(i, i + tasksPerFrame), renderStep));
        const count = (state: TaskState) => states.filter(other => other === state).length;
        const chunk: Chunk = {states, done: count('done'), skipped: count('skipped')};
        if (isOpen || !isFinal(chunk)) chunk.tasks = tasks;
        return chunk;
    }

    // What the chunks that weren't loaded have in common.
    #getRest(): TaskState | undefined {
        if (!this.#counts) return undefined;
        const {total, done, skipped} = this.#counts;
        if (done === total) return 'done';
        if (skipped === total) return 'skipped';
        return this.#countMissing() === 0 ? 'waiting' : undefined;
    }

    // How many finished frames weren't seen in any chunk yet.
    #countMissing(): number {
        if (!this.#counts) return 0;
        const {total, done, skipped} = this.#counts;
        const loaded = this.#chunks.filter(chunk => chunk !== undefined);
        // When all frames are the same, only what was loaded before they were can be wrong.
        if (done === total || skipped === total) return loaded.reduce((sum, {states, ...own}) => sum + states.length - own.done - own.skipped, 0);
        const seen = (key: 'done' | 'skipped') => loaded.reduce((sum, chunk) => sum + chunk[key], 0);
        return Math.max(0, done - seen('done')) + Math.max(0, skipped - seen('skipped'));
    }

    #listUnread(): Array<number> {
        const {total, done, skipped} = this.#counts!;
        const isSame = done === total || skipped === total;
        const unread: Array<number> = [];
        for (let i = 0; i < this.#chunks.length && i * CHUNK_SIZE < MAX_SCANNED_FRAMES; i++) {
            const chunk = this.#chunks[i];
            if (!this.#scanned.has(i) && (chunk ? !isFinal(chunk) : !isSame)) unread.push(i);
        }
        return unread;
    }
}

// The state of every frame in a chunk. What runs and fails now wins over what was loaded earlier.
export function getFrameStates({chunks, rest, layout}: FrameView, index: number, live: Map<number, Array<Task>>): Array<TaskState> | undefined {
    const states = chunks[index]?.states;
    if (!states && !rest) return undefined;
    return layout.frames.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE).map((frame, i) => {
        const own = live.get(frame);
        if (own) return ['failing', 'running'].find((state): state is TaskState => own.some(task => task.state === state)) ?? 'queued';
        const state = states ? states[i] : rest!;
        return state === 'done' || state === 'skipped' ? state : 'waiting';
    });
}

const toChunk = (index: number) => Math.floor(index / CHUNK_SIZE);
const isOver = (state: TaskState | undefined) => state === 'done' || state === 'skipped';
const isFinal = ({states, done, skipped}: Chunk) => done + skipped === states.length;

// A frame is done once its scripts are too. With only its scripts skipped, it still has its image.
export function getFrameState(tasks: Array<Task>, renderStep: number): TaskState {
    const {state} = tasks[renderStep];
    if (state === 'skipped') return 'skipped';
    if (tasks.some(task => task.state === 'failing')) return 'failing';
    if (tasks.some(task => task.state === 'running')) return 'running';
    if (tasks.every(task => isOver(task.state))) return 'done';
    return tasks.some(task => task.state === 'queued') ? 'queued' : 'waiting';
}
