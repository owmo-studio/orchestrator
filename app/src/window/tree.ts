import type {FrameCounts, JobDetails, JobSummary, SequenceSummary, Task, WorkerStatus} from '../../../src/client';
import type {RecentFrames, TaskList} from '../shared/api';
import {formatDate, formatDuration, formatEstimate, formatNumbers, getProject, plural} from './format';

export type RowState = 'attention' | 'failing' | 'rendering' | 'running' | 'waiting' | 'paused' | 'cancelling' | 'done' | 'skipped' | 'cancelled' | 'failed';

export const STATE_NAMES: Record<RowState, string> = {
    attention: 'Needs attention',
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
    lists: Record<string, {list?: TaskList; error?: string}>;
    recent?: RecentFrames;
}

export const listKey = (sequence: number | null) => (sequence === null ? 'job' : `${sequence}`);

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
        note: job.paused && job.status === 'needs-attention' ? 'Paused' : '',
        time: job.finishedAt ? formatDate(job.finishedAt, now) : showEstimate(timeLeft),
        canOpen: true,
        tasks: [],
    };
}

// Work that was handed out but that no worker has started is still waiting.
function getJobState({status}: JobSummary, isRunning: boolean): RowState {
    if (status === 'needs-attention') return 'attention';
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
    const live = new Map([...details.active, ...details.failing].map(task => [task.id, task]));
    const list = (sequence: number | null, level: number): Array<Row> => {
        const {list: loaded, error} = data.lists[listKey(sequence)] ?? {};
        if (!loaded) return [describeMessage(`${job.id}/${listKey(sequence)}`, level, error ?? 'Loading…', job.id)];
        const rows = groupTasks(
            loaded.tasks.map(task => updateTask(task, live, job)),
            {jobId: job.id, sequence, level, open, now},
        );
        const more = loaded.total - loaded.tasks.length;
        return more > 0 ? [...rows, describeMessage(`${job.id}/${listKey(sequence)}/more`, level, `${plural(more, 'more task')} not shown`, job.id)] : rows;
    };
    // What was loaded before stays, with the reason why it isn't newer.
    const problem = data.error ? [describeMessage(job.id, 1, data.error)] : [];
    if (!details.definition.sequence) return [...problem, ...list(null, 1)];
    const own = list(null, 1);
    // Scripts that run after all the sequences go below them.
    const isAfter = (row: Row) => row.tasks[0]?.label.startsWith('post');
    const sequences = details.sequences.flatMap(sequence => {
        const row = describeSequence(job, sequence, details, data.recent);
        return open.has(row.key) ? [row, ...list(sequence.sequence, 2)] : [row];
    });
    return [...problem, ...own.filter(row => !isAfter(row)), ...sequences, ...own.filter(isAfter)];
}

// The list of tasks is loaded less often than what is running and failing.
function updateTask(task: Task, live: Map<string, Task>, {finishedAt}: JobSummary): Task {
    const current = live.get(task.id);
    if (current) return {...task, ...current};
    return task.state === 'running' && !finishedAt ? {...task, state: 'queued'} : task;
}

function describeSequence(job: JobSummary, {sequence, seed, status, frames}: SequenceSummary, {active}: JobDetails, recent?: RecentFrames): Row {
    const running = active.filter(task => task.sequence === sequence && task.state === 'running').length;
    let state: RowState = running > 0 ? 'rendering' : 'waiting';
    if (status === 'done') state = frames.done === 0 && frames.skipped > 0 ? 'skipped' : 'done';
    if (status === 'needs-attention') state = 'attention';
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

const SHARED_STATES: ReadonlySet<RowState> = new Set(['done', 'waiting', 'skipped']);

// Frames in a row with the same state share a line, so a long sequence stays short. What fails or runs always has its own.
function groupTasks(tasks: Array<Task>, place: Place): Array<Row> {
    const rows: Array<Row> = [];
    const frames: Array<{state: RowState; tasks: Array<Task>}> = [];
    for (const task of tasks) {
        const last = frames.at(-1);
        if (task.frame !== null && last?.tasks[0].frame === task.frame) last.tasks.push(task);
        else frames.push({state: 'waiting', tasks: [task]});
    }
    for (const group of frames) group.state = getState(group.tasks);

    const counts: Partial<Record<RowState, number>> = {};
    for (let first = 0; first < frames.length;) {
        const {state, tasks: own} = frames[first];
        let end = first + 1;
        if (own[0].frame !== null && SHARED_STATES.has(state)) {
            while (end < frames.length && frames[end].tasks[0].frame !== null && frames[end].state === state) end++;
        }
        const group = frames.slice(first, end);
        first = end;
        if (group.length === 1) {
            // Making a folder only matters while it goes wrong.
            if (own[0].kind !== 'setup' || state === 'failing') rows.push(...describeOne(own, state, place));
            continue;
        }
        const number = (counts[state] = (counts[state] ?? 0) + 1);
        const row = describeRange(
            group.map(frame => frame.tasks),
            state,
            number,
            place,
        );
        rows.push(row);
        if (place.open.has(row.key)) rows.push(...group.flatMap(frame => describeOne(frame.tasks, state, {...place, level: place.level + 1})));
    }
    return rows;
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

function describeRange(frames: Array<Array<Task>>, state: RowState, number: number, {jobId, sequence, level}: Place): Row {
    const still = isStill(frames[0][0]);
    return {
        key: `${jobId}/${listKey(sequence)}/${state}-${number}`,
        level,
        kind: 'frames',
        jobId,
        sequence,
        name: `${still ? 'Stills' : 'Frames'} ${formatNumbers(frames.map(([task]) => task.frame!))}`,
        hint: plural(frames.length, still ? 'seed' : 'frame'),
        state,
        note: '',
        time: '',
        canOpen: true,
        tasks: frames.flat(),
    };
}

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
        canOpen: false,
        tasks: [task],
    }));
    return [row, ...steps];
}

// A script's label is "pre script encode.sh" or "post script encode.sh".
export function nameTask({kind, label}: Task): string {
    if (kind === 'execute') return 'Render';
    return kind === 'setup' ? 'Make the folder' : label.replace(/^\w+ script /, '');
}

function hintTask({kind, label}: Task): string {
    if (kind !== 'script') return '';
    return label.startsWith('pre') ? 'script before' : 'script after';
}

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
