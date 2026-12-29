import type {FrameCounts, JobDetails, JobSummary, SequenceSummary, Task, TaskState, WorkerStatus} from '../../../src/client';
import type {RecentFrames} from '../shared/api';
import {CHUNK_SIZE, getFrameStates, type Chunk, type FrameView} from './frameList';
import {formatDate, formatDuration, formatEstimate, formatNumbers, getProject} from './format';
import {isUniform, joinRuns, stripOfCounts, stripOfFrames, stripOfStates, type Run} from './strip';

export type RowState = 'failing' | 'rendering' | 'running' | 'waiting' | 'paused' | 'cancelling' | 'done' | 'skipped' | 'cancelled' | 'failed';

export const STATE_NAMES: Record<RowState, string> = {
    failing: 'Failing',
    rendering: 'Rendering',
    running: 'Running',
    waiting: 'Waiting',
    paused: 'Paused',
    cancelling: 'Cancelling',
    done: 'Done',
    skipped: 'Skipped',
    cancelled: 'Cancelled',
    failed: 'Failed',
};

// What was loaded about one job. Lists are kept by sequence, and "job" holds the tasks outside every sequence.
export interface JobData {
    details?: JobDetails;
    error?: string;
    lists: Record<string, {view: FrameView; error?: string}>;
    recent?: RecentFrames;
}

export const listKey = (sequence: number | null) => (sequence === null ? 'job' : `${sequence}`);

// Reads which lists of a job are open, and which chunks of those, from the keys of the open rows.
export function findOpenLists(jobId: string, open: ReadonlySet<string>): Array<{sequence: number | null; open: Array<number>}> {
    const keys = [...open].filter(key => key.startsWith(`${jobId}/`)).map(key => key.slice(jobId.length + 1));
    const listChunks = (list: string) => keys.filter(key => key.startsWith(`${list}/c`)).map(key => Number(key.slice(list.length + 2)));
    const sequences = keys.filter(key => /^\d+$/.test(key)).map(Number);
    return [null, ...sequences].map(sequence => ({sequence, open: listChunks(listKey(sequence))}));
}

export interface Row {
    // Stays the same while the job runs, so a row stays open and selected.
    key: string;
    level: number;
    kind: 'job' | 'sequence' | 'frames' | 'task' | 'message';
    jobId: string;
    sequence: number | null;
    name: string;
    hint: string;
    // Only on a job.
    project?: string;
    // In milliseconds. Null when it isn't known.
    timeLeft?: number | null;
    state?: RowState;
    frames?: FrameCounts;
    // The state of its frames in their order. Comes with `frames`.
    strip?: Array<Run>;
    note: string;
    time: string;
    canOpen: boolean;
    // The tasks this row stands for. Empty for a job or sequence, which stand for everything inside them.
    tasks: Array<Task>;
}

// A job with its own row, before what is inside it is listed.
export interface JobRow {
    job: JobSummary;
    row: Row;
}

interface Input {
    jobs: Array<JobSummary>;
    data: Record<string, JobData | undefined>;
    workers: Array<WorkerStatus>;
    now: Date;
}

export function describeJobs({jobs, data, workers, now}: Input): Array<JobRow> {
    return jobs.map(job => {
        const running = workers.flatMap(worker => worker.running).filter(({jobId}) => jobId === job.id).length;
        return {job, row: describeJob(job, data[job.id], running, now)};
    });
}

// Lists what is inside each open job below it, in the order it runs.
export function buildRows(jobs: Array<JobRow>, {data, open, now}: Pick<Input, 'data' | 'now'> & {open: ReadonlySet<string>}): Array<Row> {
    return jobs.flatMap(({job, row}) => (open.has(row.key) ? [row, ...listInside(job, data[job.id], open, now)] : [row]));
}

function describeJob(job: JobSummary, data: JobData | undefined, running: number, now: Date): Row {
    const timeLeft = job.finishedAt ? null : estimateTimeLeft(job.frames, data?.recent, running);
    return {
        key: job.id,
        level: 0,
        kind: 'job',
        jobId: job.id,
        sequence: null,
        name: job.name,
        hint: '',
        project: getProject(job.outputPath),
        timeLeft,
        state: getJobState(job, running > 0),
        frames: job.frames,
        strip: stripOfJob(job, data),
        note: job.paused && job.status === 'needs-attention' ? 'Paused' : '',
        time: job.finishedAt ? formatDate(job.finishedAt, now) : showEstimate(timeLeft),
        canOpen: true,
        tasks: [],
    };
}

function stripOfJob({frames, finishedAt}: JobSummary, data: JobData | undefined): Array<Run> {
    const details = data?.details;
    // What was loaded while the job still ran is no good once it's over.
    if (!details || isUniform(frames) || details.finishedAt !== finishedAt) return stripOfCounts(frames);
    return joinRuns(details.sequences.flatMap(item => stripOfFrames(item.frames, data.lists[listKey(item.sequence)]?.view, findLive(details, item.sequence))));
}

// What runs and fails in one list, by frame.
export function findLive({active, failing, definition}: JobDetails, sequence: number | null): Map<number, Array<Task>> {
    return groupByFrame([...active, ...failing].filter(task => !definition.sequence || task.sequence === sequence));
}

// Work that was handed out but that no worker has started is still waiting.
function getJobState({status}: JobSummary, isRunning: boolean): RowState {
    if (status === 'needs-attention') return 'failing';
    if (status === 'running') return isRunning ? 'rendering' : 'waiting';
    return status;
}

function estimateTimeLeft({total, done, skipped}: FrameCounts, recent: RecentFrames | undefined, running: number): number | null {
    const left = total - done - skipped;
    return recent?.averageTime && left > 0 ? (left * recent.averageTime) / Math.max(1, running) : null;
}

const showEstimate = (ms: number | null) => (ms === null ? '' : formatEstimate(ms));

function listInside(job: JobSummary, data: JobData | undefined, open: ReadonlySet<string>, now: Date): Array<Row> {
    const details = data?.details;
    if (!details) return [describeMessage(job.id, 1, data?.error ?? 'Loading…')];
    const list = (sequence: number | null, level: number): Inside =>
        listTasks(job, details, data.lists[listKey(sequence)], {jobId: job.id, sequence, level, open, now});
    // What was loaded before stays, with the reason why it isn't newer.
    const problem = data.error ? [describeMessage(job.id, 1, data.error)] : [];
    const {before, frames, after} = list(null, 1);
    if (!details.definition.sequence) return [...problem, ...before, ...frames, ...after];
    const sequences = details.sequences.flatMap(sequence => {
        const row = describeSequence(job, sequence, details, data);
        if (!open.has(row.key)) return [row];
        const inside = list(sequence.sequence, 2);
        return [row, ...inside.before, ...inside.frames, ...inside.after];
    });
    return [...problem, ...before, ...sequences, ...after];
}

// The list of tasks is loaded less often than what is running and failing.
function updateTask(task: Task, live: Map<string, Task>, {finishedAt}: JobSummary): Task {
    const current = live.get(task.id);
    if (current) return {...task, ...current};
    return task.state === 'running' && !finishedAt ? {...task, state: 'queued'} : task;
}

function describeSequence(job: JobSummary, {sequence, seed, status, frames}: SequenceSummary, details: JobDetails, {lists, recent}: JobData): Row {
    const {active} = details;
    const running = active.filter(task => task.sequence === sequence && task.state === 'running').length;
    let state: RowState = running > 0 ? 'rendering' : 'waiting';
    if (status === 'done') state = frames.done === 0 && frames.skipped > 0 ? 'skipped' : 'done';
    if (status === 'needs-attention') state = 'failing';
    if (job.finishedAt && status !== 'done') state = job.status === 'cancelled' ? 'cancelled' : 'failed';
    return {
        key: `${job.id}/${sequence}`,
        level: 1,
        kind: 'sequence',
        jobId: job.id,
        sequence,
        name: `Sequence ${sequence}`,
        hint: `seed ${seed}`,
        state,
        frames,
        strip: stripOfFrames(frames, lists[listKey(sequence)]?.view, findLive(details, sequence)),
        note: '',
        time: job.finishedAt ? '' : showEstimate(estimateTimeLeft(frames, recent, running)),
        canOpen: true,
        tasks: [],
    };
}

function describeMessage(id: string, level: number, text: string, jobId = id): Row {
    return {key: `${id}/message`, level, kind: 'message', jobId, sequence: null, name: text, hint: '', note: '', time: '', canOpen: false, tasks: []};
}

interface Place {
    jobId: string;
    sequence: number | null;
    level: number;
    open: ReadonlySet<string>;
    now: Date;
}

interface Inside {
    before: Array<Row>;
    frames: Array<Row>;
    after: Array<Row>;
}

// Lists tasks the way the job is laid out, so a row never moves, splits or joins others while the job runs.
function listTasks(job: JobSummary, details: JobDetails, loaded: JobData['lists'][string] | undefined, place: Place): Inside {
    const {jobId, sequence, level, open} = place;
    const message = (text: string, id = ''): Row => describeMessage(`${jobId}/${listKey(sequence)}${id}`, level, text, jobId);
    if (!loaded) return {before: [message('Loading…')], frames: [], after: []};
    const {view, error} = loaded;
    const {layout, chunks} = view;
    const isAll = !details.definition.sequence;
    const live = new Map([...details.active, ...details.failing].filter(task => isAll || task.sequence === sequence).map(task => [task.id, task]));
    const describe = (tasks: Array<Task>, own: Place) => {
        const current = tasks.map(task => updateTask(task, live, job));
        const state = endState(getState(current), job);
        // Making a folder only matters while it goes wrong.
        return current[0].kind !== 'setup' || state === 'failing' ? describeOne(current, state, own) : [];
    };
    const listFrames = (chunk: Chunk | undefined, own: Place, id: string): Array<Row> => {
        if (!chunk?.tasks) return [{...message(error ?? 'Loading…', id), level: own.level}];
        const rows: Array<Row> = [];
        for (let i = 0; i < chunk.tasks.length; i += layout.tasksPerFrame) rows.push(...describe(chunk.tasks.slice(i, i + layout.tasksPerFrame), own));
        return rows;
    };
    const frames = (): Array<Row> => {
        if (layout.frames.length === 0) return [];
        if (chunks.length === 1) return listFrames(chunks[0], place, '');
        const liveFrames = groupByFrame(live.values());
        return Array.from(chunks, (chunk, i) => {
            const row = describeChunk(job, view, i, liveFrames, place);
            return open.has(row.key) ? [row, ...listFrames(chunk, {...place, level: level + 1}, `/${i}`)] : [row];
        }).flat();
    };
    const problem = error && chunks.length !== 1 ? [message(error)] : [];
    return {
        before: [...problem, ...view.head.flatMap(task => describe([task], place))],
        frames: frames(),
        after: view.tail.flatMap(task => describe([task], place)),
    };
}

function groupByFrame(tasks: Iterable<Task>): Map<number, Array<Task>> {
    const frames = new Map<number, Array<Task>>();
    for (const task of tasks) if (task.frame !== null) frames.set(task.frame, [...(frames.get(task.frame) ?? []), task]);
    return frames;
}

function describeChunk(job: JobSummary, view: FrameView, index: number, live: Map<number, Array<Task>>, {jobId, sequence, level}: Place): Row {
    const numbers = view.layout.frames.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
    const states = getFrameStates(view, index, live);
    const counts: FrameCounts = {total: numbers.length, waiting: 0, active: 0, failing: 0, skipped: 0, done: 0};
    for (const state of states ?? []) counts[state === 'running' || state === 'queued' ? 'active' : state]++;
    let state: RowState = 'waiting';
    if (counts.failing > 0) state = 'failing';
    else if (states?.includes('running')) state = 'rendering';
    else if (counts.skipped === counts.total) state = 'skipped';
    else if (counts.done + counts.skipped === counts.total) state = 'done';
    return {
        key: `${jobId}/${listKey(sequence)}/c${index}`,
        level,
        kind: 'frames',
        jobId,
        sequence,
        name: `${sequence === null ? 'Still' : 'Frame'}${numbers.length > 1 ? 's' : ''} ${formatNumbers(numbers)}`,
        hint: '',
        state: states && endState(state, job),
        frames: states && counts,
        strip: states && stripOfStates(states),
        note: '',
        time: '',
        canOpen: true,
        tasks: numbers.flatMap(frame => live.get(frame) ?? []),
    };
}

// Nothing waits any more in a job that was stopped.
function endState(state: RowState, {finishedAt, status}: JobSummary): RowState {
    return state === 'waiting' && finishedAt && (status === 'cancelled' || status === 'failed') ? status : state;
}

function getState(tasks: Array<Task>): RowState {
    const has = (state: Task['state']) => tasks.some(task => task.state === state);
    if (has('failing')) return 'failing';
    if (has('running')) return tasks.some(({state, kind}) => state === 'running' && kind === 'execute') ? 'rendering' : 'running';
    if (tasks.every(({state}) => state === 'done')) return 'done';
    // With only its scripts skipped, a frame still has its image.
    if (has('skipped')) return tasks.some(({kind, state}) => kind === 'execute' && state === 'done') ? 'done' : 'skipped';
    return 'waiting';
}

const isStill = ({sequence}: Task) => sequence === null;

// One frame with the scripts that belong to it, or one task of its own.
function describeOne(tasks: Array<Task>, state: RowState, {jobId, sequence, level, open, now}: Place): Array<Row> {
    const [first] = tasks;
    const isFrame = first.frame !== null;
    const current = tasks.find(task => task.state === 'failing' || task.state === 'running') ?? tasks.find(({kind}) => kind === 'execute') ?? first;
    const row: Row = {
        key: isFrame ? `${jobId}/${listKey(sequence)}/f${first.frame}` : `${jobId}/${first.id}`,
        level,
        kind: 'task',
        jobId,
        sequence,
        name: isFrame ? `${isStill(first) ? 'Still' : 'Frame'} ${first.frame}` : nameTask(first),
        hint: isFrame ? (isStill(first) ? (first.seed ?? '') : '') : hintTask(first),
        state,
        note: describeNow(current, now),
        time: getTimeTaken(tasks),
        ...(tasks.length > 1 && {frames: countSteps(tasks), strip: stripOfStates(tasks.map(task => task.state))}),
        canOpen: tasks.length > 1,
        tasks,
    };
    if (!row.canOpen || !open.has(row.key)) return [row];
    const steps = tasks.map((task): Row => ({
        ...row,
        key: `${jobId}/${task.id}/step`,
        level: level + 1,
        name: nameTask(task),
        hint: hintTask(task),
        state: getState([task]),
        note: describeNow(task, now),
        time: getTimeTaken([task]),
        frames: undefined,
        strip: undefined,
        canOpen: false,
        tasks: [task],
    }));
    return [row, ...steps];
}

// For a frame with scripts, its progress is how many of its tasks are done.
function countSteps(tasks: Array<Task>): FrameCounts {
    const count = (...states: Array<TaskState>) => tasks.filter(({state}) => states.includes(state)).length;
    return {
        total: tasks.length,
        waiting: count('waiting'),
        active: count('running', 'queued'),
        failing: count('failing'),
        skipped: count('skipped'),
        done: count('done'),
    };
}

// A script's label is "pre script encode.sh" or "post script encode.sh".
export function nameTask({kind, label}: Task): string {
    if (kind === 'execute') return 'Render';
    return kind === 'setup' ? 'Make the folder' : label.replace(/^\w+ script /, '');
}

// Rows are in the order they run, so it doesn't say whether it runs before or after the frames.
const hintTask = ({kind}: Task) => (kind === 'script' ? 'script' : '');

function describeNow({state, startedAt, retryAt, waitingFor}: Task, now: Date): string {
    if (state === 'failing') return retryAt ? `Tries again in ${formatDuration(Date.parse(retryAt) - now.getTime())}` : 'Tries again next';
    if (state !== 'running') return '';
    if (waitingFor) return `Waiting for ${waitingFor}`;
    return startedAt ? `${formatDuration(now.getTime() - Date.parse(startedAt))} so far` : '';
}

function getTimeTaken(tasks: Array<Task>): string {
    const taken = tasks.filter(({state, startedAt, finishedAt}) => state === 'done' && startedAt && finishedAt);
    if (taken.length === 0 || tasks.some(({state}) => state !== 'done')) return '';
    return formatDuration(taken.reduce((sum, {startedAt, finishedAt}) => sum + Date.parse(finishedAt!) - Date.parse(startedAt!), 0));
}
