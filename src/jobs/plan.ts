import {parseFrameRanges} from '../common/frameRanges';
import {shorten} from '../common/text';
import {FIRST_RETRY_WAIT_MS, MAX_FAILING, MAX_RETRY_WAIT_MS, POOL_SIZE} from '../constants';
import type {Frame, FrameRange, Script, ScriptVariables} from '../interfaces';
import {
    getExecuteQueue,
    type FrameCounts,
    type JobDefinition,
    type Pool,
    type SequenceSummary,
    type Task,
    type TaskFailure,
    type TaskFilter,
    type TaskKind,
    type TaskPage,
    type TaskResult,
    type TaskState,
} from './types';

// Older finished tasks keep their state, but not their times and machine.
const MAX_TASK_RECORDS = 5000;
const RECORDS_REMOVED_AT_ONCE = 500;
export const DEFAULT_TASK_PAGE_SIZE = 500;

type Phase = 'pre' | 'post';

// Work runs in chains, one step after another. `body` stands for everything one level down.
type Step = {kind: 'setup'; name: 'setup'} | {kind: 'script'; name: string; script: Script; when: Phase} | {kind: 'execute'; name: ''} | {kind: 'body'};

// Saved between runs of a job's workflow, so it must stay plain data.
interface ChainState {
    step: number;
    // waiting: failed, and tries again at `retryAt`.
    status: 'ready' | 'active' | 'waiting';
    // How often the current task failed since it started or was last retried.
    failures: number;
    // How many times the current task was handed out, which tells a retry apart from the original.
    starts: number;
    // The latest one. Kept while the task runs again.
    failure?: TaskFailure;
    retryAt?: number;
    // Set while a task that is to be skipped still runs.
    isSkipping?: boolean;
    // This step and the ones after it were skipped.
    skippedFrom?: number;
}

interface SequenceState {
    chain: ChainState;
    // Frames from here on haven't started. They aren't stored, so a long sequence stays small.
    nextFrame: number;
    // Frames that have started and not finished, and those with something skipped, by position.
    frames: Record<number, ChainState>;
    done: number;
}

// Failures, start, finish, position of the machine in `machines`.
type TaskRecord = [failures: number, startedAt: number, finishedAt: number, machine: number];

export interface PlanState {
    chain: ChainState;
    sequences: Array<SequenceState>;
    records: Record<string, TaskRecord>;
    machines: Array<string>;
}

export interface ReadyTask {
    id: string;
    start: number;
    failures: number;
    kind: TaskKind;
    pool: Pool;
    // True for work that belongs to the whole job instead of one sequence or frame.
    isJobTask: boolean;
    // Set for setup and scripts.
    directory: string;
    script?: Script;
    variables?: ScriptVariables;
    // Set for execute tasks.
    seed?: string;
    frame?: Frame;
}

interface HeldTask {
    id: string;
    start: number;
    pool: Pool;
    isSkipping: boolean;
}

interface Location {
    chain: ChainState;
    steps: Array<Step>;
    sequence?: number;
    frame?: number;
}

// Also resets a chain that moves on to another step, so it lists everything about the current task.
const newChain = (step = 0): ChainState => ({
    step,
    status: 'ready',
    failures: 0,
    starts: 0,
    failure: undefined,
    retryAt: undefined,
    isSkipping: undefined,
});

// Stands for everything inside a group that was skipped before it began.
const SKIPPED: ChainState = {...newChain(), skippedFrom: 0};

const isBody = ({kind}: Step) => kind === 'body';
const isFailing = ({failures}: ChainState) => failures > 0;
const wasSkipped = (chain: ChainState | undefined, step: number) => step >= (chain?.skippedFrom ?? Infinity);

// Without knowing whether a worker has picked it up.
function getCurrentState(chain: ChainState): TaskState {
    if (chain.status === 'active') return 'queued';
    return isFailing(chain) ? 'failing' : 'waiting';
}

// How long a task waits before it runs again. It doubles with each failure.
export function getRetryWait(failures: number): number {
    return Math.min(FIRST_RETRY_WAIT_MS * 2 ** (failures - 1), MAX_RETRY_WAIT_MS);
}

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
    readonly #executeStep: number;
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
        this.#executeStep = framePre.length;
        this.#frameSteps = [...framePre, {kind: 'execute', name: ''}, ...scriptSteps('post', scripts?.frame?.post)];
        this.state = state ?? {chain: newChain(), sequences: [], records: {}, machines: []};
        this.#recordCount = Object.keys(this.state.records).length;
        this.#advance();
    }

    get isFinished(): boolean {
        return this.state.chain.step >= this.#jobSteps.length;
    }

    get sequenceCount(): number {
        return this.definition.sequence ? this.definition.seeds.length : 1;
    }

    // When the next wait ends.
    get nextRetryAt(): number | undefined {
        let next: number | undefined;
        for (const {chain} of this.#openChains()) if (chain.retryAt !== undefined) next = Math.min(next ?? Infinity, chain.retryAt);
        return next;
    }

    // Lets tasks whose wait is over start again.
    endWaits(now: number): void {
        for (const {chain} of this.#openChains()) if (chain.retryAt !== undefined && chain.retryAt <= now) this.#endWait(chain);
    }

    // How many tasks could start now if the pool had room. `take` succeeds at least this many times,
    // and can succeed more often, because starting a frame can open the next sequence.
    countReady(pool: Pool): number {
        return [...this.#readyChains(pool)].length + (this.#startsFrames(pool) ? this.#countUnstarted() : 0);
    }

    // Starts the next task for a pool: earlier sequences first, then earlier frames.
    take(pool: Pool): ReadyTask | undefined {
        const [location] = this.#readyChains(pool);
        // Frames that haven't started come after all of their sequence's open ones, but before the next sequence.
        const unstarted = this.#startsFrames(pool) ? this.#takeUnstarted(location?.sequence) : undefined;
        return unstarted ?? (location && this.#start(location));
    }

    // The task gives up its spot, and waits before it runs again.
    fail(id: string, failure: TaskFailure): void {
        const chain = this.#end(id)?.chain;
        if (!chain) return;
        chain.failures++;
        chain.status = 'waiting';
        chain.failure = {...failure, message: shorten(failure.message)};
        chain.retryAt = failure.failedAt + getRetryWait(chain.failures);
        this.#advance();
    }

    // Puts a task that was cancelled or gave up its spot back where it was.
    release(id: string): void {
        const location = this.#end(id);
        if (location) location.chain.status = 'ready';
    }

    finish(id: string, {machine, startedAt, finishedAt}: TaskResult): void {
        const location = this.#end(id);
        if (!location) return;
        const {chain, steps, sequence, frame} = location;
        const {machines, records} = this.state;
        if (!machines.includes(machine)) machines.push(machine);
        records[id] = [chain.failures, startedAt, finishedAt, machines.indexOf(machine)];
        this.#recordCount++;
        if (this.#recordCount > MAX_TASK_RECORDS) {
            for (const oldId of Object.keys(records).slice(0, RECORDS_REMOVED_AT_ONCE)) delete records[oldId];
            this.#recordCount -= RECORDS_REMOVED_AT_ONCE;
        }
        Object.assign(chain, newChain(chain.step + 1));
        if (frame !== undefined && chain.step >= steps.length) {
            delete this.state.sequences[sequence!].frames[frame];
            this.state.sequences[sequence!].done++;
        }
        this.#advance();
    }

    // Lets failing tasks run again at once, with their waits starting over. Throws when one isn't failing, and changes nothing.
    retry(ids: Array<string>): void {
        for (const {chain} of ids.map(id => this.#findFailing(id))) {
            chain.failures = 0;
            this.#endWait(chain);
        }
    }

    // Skips failing tasks for good, along with everything that needs them. One that is running again is skipped once it
    // has stopped. Throws when one isn't failing, and changes nothing.
    skip(ids: Array<string>): void {
        for (const location of ids.map(id => this.#findFailing(id))) {
            if (location.chain.status === 'active') location.chain.isSkipping = true;
            else this.#skip(location);
        }
    }

    // Everything that skipping these tasks would skip, in the order it runs.
    previewSkip(ids: Array<string>): TaskPage {
        const copy = new JobPlan(this.definition, JSON.parse(JSON.stringify(this.state)) as PlanState);
        copy.skip(ids);
        for (const {id, isSkipping} of copy.listHeld()) if (isSkipping) copy.release(id);
        const isNew = [...this.#everyTask()].map(([state]) => state !== 'skipped');
        const skipped = [...copy.#everyTask()].filter(([state], i) => state === 'skipped' && isNew[i]);
        return {tasks: skipped.slice(0, DEFAULT_TASK_PAGE_SIZE).map(([, describe]) => describe()), total: skipped.length};
    }

    // The tasks that hold a spot in a pool.
    listHeld(): Array<HeldTask> {
        const held: Array<HeldTask> = [];
        for (const location of this.#openChains()) {
            const {chain, steps} = location;
            if (chain.status !== 'active') continue;
            held.push({id: this.#idOf(location), start: chain.starts, pool: this.#poolOf(steps[chain.step])!, isSkipping: Boolean(chain.isSkipping)});
        }
        return held;
    }

    // Everything that failed and hasn't worked since, including what is running again.
    listFailing(): Array<Task> {
        return this.#describeChains(isFailing);
    }

    listActive(): Array<Task> {
        return this.#describeChains(({status}) => status === 'active');
    }

    countFailing(): number {
        return [...this.#openChains()].filter(({chain}) => isFailing(chain)).length;
    }

    countFrames(): FrameCounts {
        const counts: FrameCounts = {total: 0, waiting: 0, active: 0, failing: 0, skipped: 0, done: 0};
        for (let index = 0; index < this.sequenceCount; index++) {
            const frames = this.#countFramesOf(index);
            for (const key of Object.keys(counts) as Array<keyof FrameCounts>) counts[key] += frames[key];
        }
        return counts;
    }

    listSequences(): Array<SequenceSummary> {
        return Array.from({length: this.sequenceCount}, (_, index) => {
            const sequence = this.state.sequences[index] as SequenceState | undefined;
            const isSequence = Boolean(this.definition.sequence);
            const isDone = this.isFinished || (sequence && sequence.chain.step >= this.#sequenceSteps.length);
            const needsAttention = sequence && [sequence.chain, ...Object.values(sequence.frames)].some(isFailing);
            return {
                sequence: isSequence ? index + 1 : null,
                seed: isSequence ? this.definition.seeds[index] : null,
                outputPath: this.#sequencePath(index),
                status: isDone ? 'done' : needsAttention ? 'needs-attention' : sequence ? 'running' : 'waiting',
                frames: this.#countFramesOf(index),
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
        if (step?.kind === 'execute') return getExecuteQueue(this.definition.tag);
        if (step?.kind === 'script') return 'script';
        if (step?.kind === 'setup') return 'setup';
        return undefined;
    }

    // So many failures mean the job itself is broken, and each one takes up room in its saved state.
    get #isHeldBack(): boolean {
        return this.countFailing() >= MAX_FAILING;
    }

    #startsFrames(pool: Pool): boolean {
        return this.#poolOf(this.#frameSteps[0]) === pool;
    }

    #endWait(chain: ChainState): void {
        if (chain.status === 'waiting') chain.status = 'ready';
        chain.retryAt = undefined;
    }

    #isRunningFrames({chain}: SequenceState): boolean {
        return this.#sequenceSteps[chain.step]?.kind === 'body';
    }

    // Its folder and scripts come first, and later sequences wait for them. A failing one holds nobody up.
    #isPreparing({chain}: SequenceState): boolean {
        return !isFailing(chain) && this.#sequenceSteps.slice(chain.step + 1).some(isBody);
    }

    // Sequences whose frames can start now, in order.
    *#startableSequences(): Generator<[number, SequenceState]> {
        if (this.#isHeldBack) return;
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

    // Tasks that can start now, apart from frames that never started.
    *#readyChains(pool: Pool): Generator<Location> {
        const isHeldBack = this.#isHeldBack;
        for (const location of this.#openChains()) {
            const {chain, steps} = location;
            if (chain.status !== 'ready' || this.#poolOf(steps[chain.step]) !== pool) continue;
            if (!isHeldBack || chain.failure) yield location;
        }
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
                for (const [key, chain] of Object.entries(sequence.frames))
                    if (chain.step < this.#frameSteps.length) yield {chain, steps: this.#frameSteps, sequence: index, frame: Number(key)};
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
            failures: chain.failures,
            kind: step.kind,
            pool: this.#poolOf(step)!,
            isJobTask: sequence === undefined,
            directory: sequence === undefined ? this.definition.outputPath : this.#sequencePath(sequence),
        };
        if (step.kind === 'script') {
            task.script = step.script;
            task.variables = this.#describeForScript(step.when, sequence, frame);
        }
        if (step.kind === 'execute') Object.assign(task, {seed: this.#seedOf(sequence!, frame!), frame: this.definition.sequence ? this.#frames[frame!] : 0});
        // Starting one of the last frames of a sequence can open the next one.
        this.#openSequences();
        return task;
    }

    // The task that just ended. Undefined if it was to be skipped, which then happens now.
    #end(id: string): Location | undefined {
        const location = this.#find(id, 'active', ({status}) => status === 'active');
        if (!location.chain.isSkipping) return location;
        this.#skip(location);
        return undefined;
    }

    // Everything after a task needs it: the rest of its own list, then the scripts that follow its sequence and the job.
    #skip({chain, steps, sequence, frame}: Location): void {
        const from = chain.step;
        Object.assign(chain, newChain(steps.length), {skippedFrom: from});
        const {chain: jobChain, sequences} = this.state;
        if (sequence !== undefined) jobChain.skippedFrom = this.#jobSteps.findIndex(isBody) + 1;
        if (frame !== undefined) {
            sequences[sequence!].chain.skippedFrom = this.#sequenceSteps.findIndex(isBody) + 1;
            // Its image is there, and only its scripts were skipped.
            if (from > this.#executeStep) sequences[sequence!].done++;
        }
        this.#advance();
    }

    // Moves every group on once all the work inside it has finished.
    #advance(): void {
        const {chain, sequences} = this.state;
        if (this.#jobSteps[chain.step]?.kind !== 'body') return;
        for (const sequence of sequences) {
            if (!this.#isRunningFrames(sequence) || sequence.nextFrame < this.#frames.length) continue;
            if (Object.values(sequence.frames).every(({step}) => step >= this.#frameSteps.length)) this.#leaveBody(sequence.chain, this.#sequenceSteps);
        }
        this.#openSequences();
        if (sequences.length === this.sequenceCount && sequences.every(sequence => sequence.chain.step >= this.#sequenceSteps.length)) {
            this.#leaveBody(chain, this.#jobSteps);
        }
    }

    // Once something inside a group was skipped, so is everything after it.
    #leaveBody(chain: ChainState, steps: Array<Step>): void {
        chain.step = chain.skippedFrom === undefined ? chain.step + 1 : steps.length;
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

    // How many of a sequence's execute tasks are still to be handed out, leaving out those that wait after a failure.
    #countComing(sequence: SequenceState): number {
        if (this.#isPreparing(sequence)) return this.#frames.length;
        if (!this.#isRunningFrames(sequence)) return 0;
        const open = Object.values(sequence.frames).filter(({step, status}) => step <= this.#executeStep && status === 'ready');
        return this.#frames.length - sequence.nextFrame + open.length;
    }

    #findFailing(id: string): Location {
        return this.#find(id, 'failing', isFailing);
    }

    #find(id: string, expected: string, isExpected: (chain: ChainState) => boolean): Location {
        for (const location of this.#openChains()) if (this.#idOf(location) === id && isExpected(location.chain)) return location;
        for (const [state, , taskId] of this.#everyTask()) if (taskId === id) throw new Error(`${id} is ${state}, not ${expected}`);
        throw new Error(`There is no task called ${id} in this job`);
    }

    #seedOf(sequence: number, frame: number): string {
        return this.definition.seeds[this.definition.sequence ? sequence : frame];
    }

    #sequencePath(sequence: number): string {
        const {outputPath, seeds, sequence: settings} = this.definition;
        return settings?.perSeedDirectory ? `${outputPath}/${seeds[sequence]}` : outputPath;
    }

    #describeForScript(when: Phase, sequence?: number, frame?: number): ScriptVariables {
        const {width, height, sequence: settings} = this.definition;
        const isForJob = sequence === undefined;
        const isForFrame = frame !== undefined;
        const timing = isForJob ? undefined : settings;
        return {
            EVENT: isForJob ? 'work' : isForFrame ? 'frame' : 'sequence',
            WHEN: when,
            SEED: isForJob ? '' : this.#seedOf(sequence, frame ?? 0),
            WIDTH: isForJob ? '' : `${width}`,
            HEIGHT: isForJob ? '' : `${height}`,
            PADDING: `${timing?.padding ?? ''}`,
            FRAMERATE: `${timing?.fps ?? ''}`,
            COUNT: timing && !isForFrame ? `${this.#frames.length}` : '',
            FRAME: timing && isForFrame ? `${this.#frames[frame]}` : '',
        };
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

    #describeChains(isIncluded: (chain: ChainState) => boolean): Array<Task> {
        const tasks: Array<Task> = [];
        for (const {chain, steps, sequence, frame} of this.#openChains()) {
            if (isIncluded(chain)) tasks.push(this.#describe(steps[chain.step], getCurrentState(chain), chain, sequence, frame));
        }
        return tasks;
    }

    #describe(step: Step, state: TaskState, chain: ChainState | undefined, sequence?: number, frame?: number): Task {
        if (step.kind === 'body') throw new Error('A group of tasks cannot be described as one');
        const id = this.#idFor(step, sequence, frame);
        const [failures, startedAt, finishedAt, machine] = this.state.records[id] ?? [];
        const toDate = (time: number | undefined) => (time === undefined ? null : new Date(time).toISOString());
        return {
            id,
            kind: step.kind,
            label: step.kind === 'script' ? `${step.when} script ${step.script.path.split('/').pop()}` : step.kind,
            sequence: sequence !== undefined && this.definition.sequence ? sequence + 1 : null,
            frame: frame === undefined ? null : this.#frames[frame],
            seed: sequence === undefined || (frame === undefined && !this.definition.sequence) ? null : this.#seedOf(sequence, frame ?? 0),
            state,
            failures: failures ?? chain?.failures ?? 0,
            error: chain?.failure?.message ?? null,
            machine: machine === undefined ? (chain?.failure?.machine ?? null) : this.state.machines[machine],
            startedAt: toDate(startedAt),
            finishedAt: toDate(finishedAt ?? (state === 'failing' ? chain?.failure?.failedAt : undefined)),
            retryAt: toDate(chain?.retryAt),
            outputPath: step.kind === 'execute' ? `${this.#sequencePath(sequence!)}/${this.#fileName(sequence!, frame!)}` : null,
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
                const sequenceChain = wasSkipped(chain, i) ? SKIPPED : sequence?.chain;
                for (const [j, sequenceStep] of this.#sequenceSteps.entries()) {
                    if (sequenceStep.kind !== 'body') {
                        yield this.#taskEntry(sequenceStep, j, sequenceChain, index);
                        continue;
                    }
                    for (let frame = 0; frame < this.#frames.length; frame++) {
                        const isFinished = sequence !== undefined && frame < sequence.nextFrame && !sequence.frames[frame];
                        const ownChain = isFinished ? newChain(this.#frameSteps.length) : sequence?.frames[frame];
                        const frameChain = wasSkipped(sequenceChain, j) ? SKIPPED : ownChain;
                        for (const [k, frameStep] of this.#frameSteps.entries()) yield this.#taskEntry(frameStep, k, frameChain, index, frame);
                    }
                }
            }
        }
    }

    #taskEntry(step: Step, position: number, chain?: ChainState, sequence?: number, frame?: number): [TaskState, () => Task, string] {
        const isCurrent = chain?.step === position;
        let state: TaskState = 'waiting';
        if (wasSkipped(chain, position)) state = 'skipped';
        else if (chain && position < chain.step) state = 'done';
        else if (chain && isCurrent) state = getCurrentState(chain);
        return [state, () => this.#describe(step, state, isCurrent ? chain : undefined, sequence, frame), this.#idFor(step, sequence, frame)];
    }

    #countFramesOf(index: number): FrameCounts {
        const total = this.#frames.length;
        const sequence = this.state.sequences[index] as SequenceState | undefined;
        const isSkipped = wasSkipped(this.state.chain, this.#jobSteps.findIndex(isBody)) || wasSkipped(sequence?.chain, this.#sequenceSteps.findIndex(isBody));
        if (isSkipped) return {total, waiting: 0, active: 0, failing: 0, skipped: total, done: 0};
        const chains = Object.values(sequence?.frames ?? {});
        const active = chains.filter(({status}) => status === 'active').length;
        const failing = chains.filter(chain => getCurrentState(chain) === 'failing').length;
        const skipped = chains.filter(chain => wasSkipped(chain, this.#executeStep)).length;
        const done = sequence?.done ?? 0;
        return {total, waiting: total - active - failing - skipped - done, active, failing, skipped, done};
    }
}

function expandRanges(ranges: Array<FrameRange>): Array<Frame> {
    const frames = new Set<Frame>();
    for (const {start, end} of ranges) for (let frame = start; frame <= end; frame++) frames.add(frame);
    return [...frames];
}
