import {parseFrameRanges} from '../common/frameRanges';
import {MAX_SUSPENDED, POOL_SIZE} from '../constants';
import type {Frame, FrameRange, Script} from '../interfaces';
import type {FrameCounts, JobDefinition, Pool, SequenceSummary, Task, TaskFailure, TaskFilter, TaskKind, TaskPage, TaskResult, TaskState} from './types';

// Older finished tasks keep their state, but not their times and machine.
const MAX_TASK_RECORDS = 5000;
const RECORDS_REMOVED_AT_ONCE = 500;
const MAX_ERROR_LENGTH = 2000;
// Enough to say what failed. The rest goes to the end of the output, which usually holds the cause.
const ERROR_START_LENGTH = 200;
export const DEFAULT_TASK_PAGE_SIZE = 500;

type Phase = 'pre' | 'post';

// Work runs in chains, one step after another. `body` stands for everything one level down.
type Step = {kind: 'setup'; name: 'setup'} | {kind: 'script'; name: string; script: Script; when: Phase} | {kind: 'capture'; name: ''} | {kind: 'body'};

// Saved between runs of a job's workflow, so it must stay plain data.
interface ChainState {
    step: number;
    status: 'ready' | 'active' | 'suspended';
    runs: number;
    // How many times the current task was handed out, which tells a retry apart from the original.
    starts: number;
    failure?: TaskFailure;
}

interface SequenceState {
    chain: ChainState;
    // Frames from here on haven't started. They aren't stored, so a long sequence stays small.
    nextFrame: number;
    // Frames that have started and not finished, by position.
    frames: Record<number, ChainState>;
    done: number;
}

// Runs used, start, finish, position of the machine in `machines`.
type TaskRecord = [runs: number, startedAt: number, finishedAt: number, machine: number];

export interface PlanState {
    chain: ChainState;
    sequences: Array<SequenceState>;
    skipped: Array<string>;
    records: Record<string, TaskRecord>;
    machines: Array<string>;
}

export interface ReadyTask {
    id: string;
    start: number;
    kind: TaskKind;
    pool: Pool;
    // True for work that belongs to the whole job instead of one sequence or frame.
    isJobTask: boolean;
    // Set for setup and scripts.
    directory: string;
    script?: Script;
    scriptArgs?: Array<string>;
    // Set for captures.
    seed?: string;
    frame?: Frame;
}

interface Location {
    chain: ChainState;
    steps: Array<Step>;
    sequence?: number;
    frame?: number;
}

const newChain = (): ChainState => ({step: 0, status: 'ready', runs: 0, starts: 0});

function scriptSteps(when: Phase, scripts: Array<Script> | undefined): Array<Step> {
    return (scripts ?? []).map((script, i) => ({kind: 'script', name: `${when}-${i + 1}`, script, when}));
}

// Decides which of a job's tasks can run, in which order, and what is left. It never touches Temporal.
export class JobPlan {
    readonly state: PlanState;
    readonly #frames: Array<Frame>;
    readonly #jobSteps: Array<Step>;
    readonly #sequenceSteps: Array<Step>;
    readonly #frameSteps: Array<Step>;
    readonly #captureStep: number;
    readonly #skipped: Set<string>;
    #recordCount: number;

    constructor(
        readonly definition: JobDefinition,
        state?: PlanState,
    ) {
        const {scripts, sequence, seeds} = definition;
        this.#frames = sequence ? expandRanges(parseFrameRanges(sequence.frames)) : seeds.map((_, i) => i + 1);
        const setup: Array<Step> = [{kind: 'setup', name: 'setup'}];
        this.#jobSteps = [...setup, ...scriptSteps('pre', scripts?.work?.pre), {kind: 'body'}, ...scriptSteps('post', scripts?.work?.post)];
        this.#sequenceSteps = sequence
            ? [
                  ...(sequence.perSeedDirectory ? setup : []),
                  ...scriptSteps('pre', scripts?.sequence?.pre),
                  {kind: 'body'},
                  ...scriptSteps('post', scripts?.sequence?.post),
              ]
            : [{kind: 'body'}];
        const framePre = scriptSteps('pre', scripts?.frame?.pre);
        this.#captureStep = framePre.length;
        this.#frameSteps = [...framePre, {kind: 'capture', name: ''}, ...scriptSteps('post', scripts?.frame?.post)];
        this.state = state ?? {chain: newChain(), sequences: [], skipped: [], records: {}, machines: []};
        this.#skipped = new Set(this.state.skipped);
        this.#recordCount = Object.keys(this.state.records).length;
        this.#advance();
    }

    get isFinished(): boolean {
        return this.state.chain.step >= this.#jobSteps.length;
    }

    get sequenceCount(): number {
        return this.definition.sequence ? this.definition.seeds.length : 1;
    }

    // How many tasks could start now if the pool had room. `take` succeeds at least this many times,
    // and can succeed more often, because starting a frame can open the next sequence.
    countReady(pool: Pool): number {
        if (this.#isHeldBack) return 0;
        let count = 0;
        for (const {chain, steps} of this.#openChains()) if (chain.status === 'ready' && this.#poolOf(steps[chain.step]) === pool) count++;
        if (this.#poolOf(this.#frameSteps[0]) === pool) count += this.#countUnstarted();
        return count;
    }

    // Starts the next task for a pool: earlier sequences first, then earlier frames.
    take(pool: Pool): ReadyTask | undefined {
        if (this.#isHeldBack) return undefined;
        for (const location of this.#openChains()) {
            const step = location.steps[location.chain.step];
            if (location.chain.status !== 'ready' || this.#poolOf(step) !== pool) continue;
            // Frames that haven't started come after all of their sequence's open ones, but before the next sequence.
            const unstarted = this.#poolOf(this.#frameSteps[0]) === pool && this.#takeUnstarted(location.sequence);
            if (unstarted) return unstarted;
            return this.#start(location);
        }
        return this.#poolOf(this.#frameSteps[0]) === pool ? this.#takeUnstarted() : undefined;
    }

    recordFailure(id: string, runs: number, failure: TaskFailure): void {
        const {chain} = this.#find(id, 'active');
        chain.runs = runs;
        chain.failure = {...failure, message: shorten(failure.message)};
    }

    suspend(id: string): void {
        this.#find(id, 'active').chain.status = 'suspended';
        this.#advance();
    }

    // Puts a task that was cancelled back where it was.
    release(id: string): void {
        this.#find(id, 'active').chain.status = 'ready';
    }

    finish(id: string, runs: number, {machine, startedAt, finishedAt}: TaskResult): void {
        const location = this.#find(id, 'active');
        const {machines, records} = this.state;
        if (!machines.includes(machine)) machines.push(machine);
        records[id] = [runs, startedAt, finishedAt, machines.indexOf(machine)];
        this.#recordCount++;
        if (this.#recordCount > MAX_TASK_RECORDS) {
            for (const oldId of Object.keys(records).slice(0, RECORDS_REMOVED_AT_ONCE)) delete records[oldId];
            this.#recordCount -= RECORDS_REMOVED_AT_ONCE;
        }
        this.#next(location);
    }

    // Throws when a task can't be retried, and changes nothing.
    retry(ids: Array<string>): void {
        for (const {chain} of ids.map(id => this.#find(id, 'suspended'))) Object.assign(chain, {status: 'ready', runs: 0});
    }

    // Throws when a task can't be skipped, and changes nothing.
    skip(ids: Array<string>): void {
        const locations = ids.map(id => this.#find(id, 'suspended'));
        for (const [i, {chain, steps}] of locations.entries()) {
            if (steps[chain.step].kind === 'setup') throw new Error(`${ids[i]} creates the output folder, so it can't be skipped`);
        }
        for (const [i, location] of locations.entries()) {
            this.#skipped.add(ids[i]);
            this.state.skipped.push(ids[i]);
            // The scripts that follow a capture need its files, so they are skipped with it.
            if (location.steps[location.chain.step].kind === 'capture') location.chain.step = location.steps.length - 1;
            this.#next(location);
        }
    }

    // The tasks that hold a spot in a pool.
    listHeld(): Array<{id: string; start: number; pool: Pool}> {
        const held: Array<{id: string; start: number; pool: Pool}> = [];
        for (const location of this.#openChains()) {
            const {chain, steps} = location;
            if (chain.status === 'active') held.push({id: this.#idOf(location), start: chain.starts, pool: this.#poolOf(steps[chain.step])!});
        }
        return held;
    }

    listSuspended(): Array<Task> {
        return this.#describeChains('suspended');
    }

    listActive(): Array<Task> {
        return this.#describeChains('active');
    }

    countSuspended(): number {
        let count = 0;
        for (const {chain} of this.#openChains()) if (chain.status === 'suspended') count++;
        return count;
    }

    countFrames(): FrameCounts {
        const counts = this.#emptyCounts(this.#frames.length * this.sequenceCount);
        for (const index of this.state.sequences.keys()) this.#addCounts(counts, index);
        counts.waiting = counts.total - counts.active - counts.suspended - counts.skipped - counts.done;
        return counts;
    }

    listSequences(): Array<SequenceSummary> {
        return Array.from({length: this.sequenceCount}, (_, index) => {
            const frames = this.#emptyCounts(this.#frames.length);
            const sequence = this.state.sequences[index] as SequenceState | undefined;
            if (sequence) this.#addCounts(frames, index);
            frames.waiting = frames.total - frames.active - frames.suspended - frames.skipped - frames.done;
            const isSequence = Boolean(this.definition.sequence);
            const status = !sequence
                ? 'waiting'
                : sequence.chain.step >= this.#sequenceSteps.length
                  ? 'done'
                  : sequence.chain.status === 'suspended' || frames.suspended > 0
                    ? 'needs-attention'
                    : 'running';
            return {
                sequence: isSequence ? index + 1 : null,
                seed: isSequence ? this.definition.seeds[index] : null,
                outputPath: this.#sequencePath(index),
                status,
                frames,
            };
        });
    }

    // Only the server knows which tasks a worker has picked up, so the caller names those.
    listTasks({states, sequence, offset = 0, limit = DEFAULT_TASK_PAGE_SIZE}: TaskFilter = {}, runningIds: Array<string> = []): TaskPage {
        const page: TaskPage = {tasks: [], total: 0};
        const running = new Set(runningIds);
        for (const [planned, describe, id] of this.#everyTask(sequence)) {
            const state = planned === 'queued' && running.has(id) ? 'running' : planned;
            if (states && !states.includes(state)) continue;
            if (page.total >= offset && page.tasks.length < limit) page.tasks.push({...describe(), state});
            page.total++;
        }
        return page;
    }

    #poolOf(step: Step | undefined): Pool | undefined {
        if (step?.kind === 'capture') return this.definition.captureType;
        if (step?.kind === 'script') return 'script';
        if (step?.kind === 'setup') return 'setup';
        return undefined;
    }

    // So many failures mean the job itself is broken, and each one takes up room in its saved state.
    get #isHeldBack(): boolean {
        return this.countSuspended() >= MAX_SUSPENDED;
    }

    #isRunningFrames({chain}: SequenceState): boolean {
        return this.#sequenceSteps[chain.step]?.kind === 'body';
    }

    // Its folder and scripts come first, and later sequences wait for them. A suspended one holds nobody up.
    #isPreparing({chain}: SequenceState): boolean {
        return chain.status !== 'suspended' && this.#sequenceSteps.slice(chain.step + 1).some(({kind}) => kind === 'body');
    }

    // Sequences whose frames can start now, in order.
    *#startableSequences(): Generator<[number, SequenceState]> {
        for (const [index, sequence] of this.state.sequences.entries()) {
            if (this.#isPreparing(sequence)) return;
            if (this.#isRunningFrames(sequence) && sequence.nextFrame < this.#frames.length) yield [index, sequence];
        }
    }

    #countUnstarted(): number {
        if (this.#jobSteps[this.state.chain.step]?.kind !== 'body') return 0;
        let count = 0;
        for (const [, sequence] of this.#startableSequences()) count += this.#frames.length - sequence.nextFrame;
        return count;
    }

    // Every chain with a current task, in the order they should run.
    *#openChains(): Generator<Location> {
        const {chain, sequences} = this.state;
        if (this.isFinished) return;
        if (this.#jobSteps[chain.step].kind !== 'body') {
            yield {chain, steps: this.#jobSteps};
            return;
        }
        for (const [index, sequence] of sequences.entries()) {
            const step = this.#sequenceSteps[sequence.chain.step] as Step | undefined;
            if (!step) continue;
            if (step.kind !== 'body') yield {chain: sequence.chain, steps: this.#sequenceSteps, sequence: index};
            // Whole-number keys are always listed in ascending order.
            else
                for (const key of Object.keys(sequence.frames))
                    yield {chain: sequence.frames[Number(key)], steps: this.#frameSteps, sequence: index, frame: Number(key)};
        }
    }

    // Starts the first unstarted frame, looking only at sequences before `end` when it is given.
    #takeUnstarted(end = Infinity): ReadyTask | undefined {
        for (const [index, sequence] of this.#startableSequences()) {
            if (index >= end) return undefined;
            const frame = sequence.nextFrame++;
            const chain = (sequence.frames[frame] = newChain());
            return this.#start({chain, steps: this.#frameSteps, sequence: index, frame});
        }
        return undefined;
    }

    #start(location: Location): ReadyTask {
        const {chain, steps, sequence, frame} = location;
        const step = steps[chain.step];
        if (step.kind === 'body') throw new Error('A group of tasks cannot be started as one');
        chain.status = 'active';
        chain.starts++;
        const task: ReadyTask = {
            id: this.#idOf(location),
            start: chain.starts,
            kind: step.kind,
            pool: this.#poolOf(step)!,
            isJobTask: sequence === undefined,
            directory: sequence === undefined ? this.definition.outputPath : this.#sequencePath(sequence),
        };
        if (step.kind === 'script') {
            const event = frame !== undefined ? 'frame' : sequence !== undefined ? 'sequence' : 'work';
            task.script = step.script;
            task.scriptArgs = [event, step.when, ...this.#scriptArgs(sequence, frame), ...(step.script.args ?? [])];
        }
        if (step.kind === 'capture') Object.assign(task, {seed: this.#seedOf(sequence!, frame!), frame: this.definition.sequence ? this.#frames[frame!] : 0});
        // Starting one of the last frames of a sequence can open the next one.
        this.#openSequences();
        return task;
    }

    #next(location: Location): void {
        const {chain, steps, sequence, frame} = location;
        Object.assign(chain, {step: chain.step + 1, status: 'ready', runs: 0, starts: 0});
        delete chain.failure;
        if (sequence !== undefined && frame !== undefined && chain.step >= steps.length) {
            const state = this.state.sequences[sequence];
            delete state.frames[frame];
            if (!this.#skipped.has(this.#idOf({...location, chain: {...chain, step: this.#captureStep}}))) state.done++;
        }
        this.#advance();
    }

    // Moves every group on once all the work inside it has finished.
    #advance(): void {
        const {chain, sequences} = this.state;
        if (this.#jobSteps[chain.step]?.kind !== 'body') return;
        for (const sequence of sequences) {
            if (this.#isRunningFrames(sequence) && sequence.nextFrame >= this.#frames.length && Object.keys(sequence.frames).length === 0)
                sequence.chain.step++;
        }
        this.#openSequences();
        if (sequences.length === this.sequenceCount && sequences.every(sequence => sequence.chain.step >= this.#sequenceSteps.length)) chain.step++;
    }

    // Keeps enough frames ready to fill a whole pool, so a job of short sequences loses no spots to later jobs,
    // and folders are ready when the frames before them run out.
    #openSequences(): void {
        const {chain, sequences} = this.state;
        if (this.#jobSteps[chain.step]?.kind !== 'body') return;
        let coming = sequences.reduce((total, sequence) => total + this.#countComing(sequence), 0);
        while (sequences.length < this.sequenceCount && coming < POOL_SIZE) {
            sequences.push({chain: newChain(), nextFrame: 0, frames: {}, done: 0});
            coming += this.#frames.length;
        }
    }

    // How many of a sequence's captures are still to be handed out, leaving out anything that waits for a decision.
    #countComing(sequence: SequenceState): number {
        if (this.#isPreparing(sequence)) return this.#frames.length;
        if (!this.#isRunningFrames(sequence)) return 0;
        const open = Object.values(sequence.frames).filter(({step, status}) => step <= this.#captureStep && status === 'ready');
        return this.#frames.length - sequence.nextFrame + open.length;
    }

    #find(id: string, status: ChainState['status']): Location {
        for (const location of this.#openChains()) {
            if (this.#idOf(location) !== id) continue;
            if (location.chain.status !== status) break;
            return location;
        }
        const [task] = this.listTasksById(id);
        if (!task) throw new Error(`There is no task called ${id} in this job`);
        throw new Error(`${id} is ${task.state}, not ${status}`);
    }

    listTasksById(id: string): Array<Task> {
        for (const [, describe, matches] of this.#everyTask()) if (matches === id) return [describe()];
        return [];
    }

    #seedOf(sequence: number, frame: number): string {
        return this.definition.seeds[this.definition.sequence ? sequence : frame];
    }

    #sequencePath(sequence: number): string {
        const {outputPath, seeds, sequence: settings} = this.definition;
        return settings?.perSeedDirectory ? `${outputPath}/${seeds[sequence]}` : outputPath;
    }

    // The order and gaps are what the existing scripts expect.
    #scriptArgs(sequence?: number, frame?: number): Array<string> {
        if (sequence === undefined) return [];
        const {width, height, sequence: settings} = this.definition;
        const seed = this.#seedOf(sequence, frame ?? 0);
        const common = [seed, `${width}`, `${height}`];
        if (!settings) return [...common, '', '', '', ''];
        const timing = [`${settings.padding}`, `${settings.fps}`];
        return frame === undefined ? [...common, ...timing, `${this.#frames.length}`, ''] : [...common, ...timing, '', `${this.#frames[frame]}`];
    }

    #idOf({chain, steps, sequence, frame}: Location): string {
        return this.#idFor(steps[chain.step], sequence, frame);
    }

    #idFor(step: Step, sequence?: number, frame?: number): string {
        const parts: Array<string> = [];
        if (sequence !== undefined && this.definition.sequence) parts.push(`s${sequence + 1}`);
        if (frame !== undefined) parts.push(`f${this.#frames[frame]}`);
        if (step.kind !== 'body' && step.name) parts.push(step.name);
        return parts.join('-');
    }

    #describeChains(status: ChainState['status']): Array<Task> {
        const tasks: Array<Task> = [];
        for (const {chain, steps, sequence, frame} of this.#openChains()) {
            if (chain.status === status) tasks.push(this.#describe(steps[chain.step], status === 'active' ? 'queued' : 'suspended', chain, sequence, frame));
        }
        return tasks;
    }

    #describe(step: Step, state: TaskState, chain: ChainState | undefined, sequence?: number, frame?: number): Task {
        if (step.kind === 'body') throw new Error('A group of tasks cannot be described as one');
        const id = this.#idFor(step, sequence, frame);
        const [runs, startedAt, finishedAt, machine] = this.state.records[id] ?? [];
        const toDate = (time: number | undefined) => (time === undefined ? null : new Date(time).toISOString());
        return {
            id,
            kind: step.kind,
            label: step.kind === 'script' ? `${step.when} script ${step.script.path.split('/').pop()}` : step.kind,
            sequence: sequence !== undefined && this.definition.sequence ? sequence + 1 : null,
            frame: frame === undefined ? null : this.#frames[frame],
            seed: sequence === undefined || (frame === undefined && !this.definition.sequence) ? null : this.#seedOf(sequence, frame ?? 0),
            state,
            runs: runs ?? chain?.runs ?? 0,
            error: chain?.failure?.message ?? null,
            machine: machine === undefined ? (chain?.failure?.machine ?? null) : this.state.machines[machine],
            startedAt: toDate(startedAt),
            finishedAt: toDate(finishedAt ?? (state === 'suspended' ? chain?.failure?.failedAt : undefined)),
            outputPath: step.kind === 'capture' ? `${this.#sequencePath(sequence!)}/${this.#fileName(sequence!, frame!)}` : null,
            waitingFor: null,
        };
    }

    #fileName(sequence: number, frame: number): string {
        const {sequence: settings} = this.definition;
        const suffix = settings ? `.${String(this.#frames[frame]).padStart(settings.padding, '0')}` : '';
        return `${this.#seedOf(sequence, frame)}${suffix}.png`;
    }

    // Every task in the order it runs, with its state. Describing one is left to the caller, because a job can have many.
    *#everyTask(onlySequence?: number): Generator<[TaskState, () => Task, string]> {
        const {chain, sequences} = this.state;
        for (const [i, step] of this.#jobSteps.entries()) {
            if (step.kind !== 'body') {
                if (onlySequence === undefined) yield this.#taskEntry(step, i, chain);
                continue;
            }
            for (let index = 0; index < this.sequenceCount; index++) {
                if (onlySequence !== undefined && onlySequence !== index + 1) continue;
                const sequence = sequences[index] as SequenceState | undefined;
                for (const [j, sequenceStep] of this.#sequenceSteps.entries()) {
                    if (sequenceStep.kind !== 'body') {
                        yield this.#taskEntry(sequenceStep, j, sequence?.chain, index);
                        continue;
                    }
                    for (let frame = 0; frame < this.#frames.length; frame++) {
                        const isFinished = sequence !== undefined && frame < sequence.nextFrame && !sequence.frames[frame];
                        const frameChain = isFinished ? {...newChain(), step: this.#frameSteps.length} : sequence?.frames[frame];
                        for (const [k, frameStep] of this.#frameSteps.entries()) yield this.#taskEntry(frameStep, k, frameChain, index, frame);
                    }
                }
            }
        }
    }

    #taskEntry(step: Step, position: number, chain?: ChainState, sequence?: number, frame?: number): [TaskState, () => Task, string] {
        const id = this.#idFor(step, sequence, frame);
        const isCurrent = chain?.step === position;
        let state: TaskState = 'waiting';
        if (chain && position < chain.step) {
            const captureWasSkipped =
                frame !== undefined && position > this.#captureStep && this.#skipped.has(this.#idFor(this.#frameSteps[this.#captureStep], sequence, frame));
            state = captureWasSkipped || this.#skipped.has(id) ? 'skipped' : 'done';
        } else if (isCurrent && chain.status !== 'ready') {
            state = chain.status === 'active' ? 'queued' : 'suspended';
        }
        return [state, () => this.#describe(step, state, isCurrent ? chain : undefined, sequence, frame), id];
    }

    #emptyCounts(total: number): FrameCounts {
        return {total, waiting: total, active: 0, suspended: 0, skipped: 0, done: 0};
    }

    #addCounts(counts: FrameCounts, index: number): void {
        const sequence = this.state.sequences[index];
        const open = Object.values(sequence.frames);
        const suspended = open.filter(({status}) => status === 'suspended').length;
        counts.suspended += suspended;
        counts.active += open.filter(({status}) => status === 'active').length;
        counts.done += sequence.done;
        counts.skipped += sequence.nextFrame - open.length - sequence.done;
    }
}

function shorten(message: string): string {
    if (message.length <= MAX_ERROR_LENGTH) return message;
    return `${message.slice(0, ERROR_START_LENGTH)}\n…\n${message.slice(ERROR_START_LENGTH - MAX_ERROR_LENGTH)}`;
}

function expandRanges(ranges: Array<FrameRange>): Array<Frame> {
    const frames = new Set<Frame>();
    for (const {start, end} of ranges) for (let frame = start; frame <= end; frame++) frames.add(frame);
    return [...frames];
}
