import type {JobSummary, Priority, Task} from '../../../src/client';
import type {FailingTasks, MenuItem} from '../shared/api';
import {plural} from './format';
import type {JobData, Row} from './tree';

const PRIORITIES: Array<[Priority, string]> = [
    ['urgent', 'Urgent'],
    ['high', 'High'],
    ['normal', 'Normal'],
    ['low', 'Low'],
];

// What the selected rows stand for, with nothing counted twice.
export interface Selection {
    title: string;
    failing: Array<FailingTasks>;
    failingCount: number;
    // What the failing work is called: "frame", "still", or "task" when scripts are part of it.
    noun: string;
    // Whole jobs that are still open. Pausing, priority and cancelling only work on those.
    jobs: Array<JobSummary>;
    // A file or folder, when one row is selected and there is something to show.
    path: string | null;
}

export function describeSelection(rows: Array<Row>, jobs: Array<JobSummary>, data: Record<string, JobData | undefined>): Selection {
    const byId = new Map(jobs.map(job => [job.id, job]));
    const canChange = (job: JobSummary | undefined) => job !== undefined && !job.finishedAt && job.status !== 'cancelling';
    const whole = rows.filter(({kind}) => kind === 'job').map(({jobId}) => byId.get(jobId)!);
    const openJobs = whole.filter(canChange);
    const failing: Array<FailingTasks> = openJobs.filter(({failingTasks}) => failingTasks > 0).map(({id}) => ({jobId: id, taskIds: null}));

    const single = new Map<string, Map<string, Task>>();
    for (const row of rows) {
        if (row.kind === 'job' || whole.some(({id}) => id === row.jobId) || !canChange(byId.get(row.jobId))) continue;
        const tasks = row.kind === 'sequence' ? (data[row.jobId]?.details?.failing ?? []).filter(({sequence}) => sequence === row.sequence) : row.tasks;
        const found = single.get(row.jobId) ?? new Map<string, Task>();
        for (const task of tasks) if (task.state === 'failing') found.set(task.id, task);
        if (found.size > 0) single.set(row.jobId, found);
    }
    for (const [jobId, tasks] of single) failing.push({jobId, taskIds: [...tasks.keys()]});

    const failingJobs = failing.filter(({taskIds}) => taskIds === null).map(({jobId}) => byId.get(jobId)!);
    const singleTasks = [...single.values()].flatMap(tasks => [...tasks.values()]);
    const kinds = new Set([
        ...failingJobs.map(({frames, failingTasks, sequenceCount}) => (frames.failing < failingTasks ? 'task' : sequenceCount > 0 ? 'frame' : 'still')),
        ...singleTasks.map(({kind, sequence}) => (kind !== 'execute' ? 'task' : sequence === null ? 'still' : 'frame')),
    ]);
    return {
        title: rows.length === 1 ? nameRow(rows[0], byId.get(rows[0].jobId)) : `${rows.length} selected`,
        failing,
        failingCount: failingJobs.reduce((sum, {failingTasks}) => sum + failingTasks, 0) + singleTasks.length,
        noun: kinds.size === 1 ? [...kinds][0] : kinds.has('task') ? 'task' : 'frame',
        jobs: openJobs,
        path: rows.length === 1 ? findPath(rows[0], byId.get(rows[0].jobId), data[rows[0].jobId]) : null,
    };
}

export function nameRow(row: Row, job: JobSummary | undefined): string {
    if (row.kind === 'job') return row.name;
    const inSequence = row.kind !== 'sequence' && row.sequence !== null ? `Sequence ${row.sequence}, ` : '';
    return `${job?.name ?? ''}: ${inSequence}${row.name}`;
}

export function findPath(row: Row, job: JobSummary | undefined, data: JobData | undefined): string | null {
    if (row.kind === 'job') return job?.outputPath ?? null;
    if (row.kind === 'sequence') return data?.details?.sequences.find(({sequence}) => sequence === row.sequence)?.outputPath ?? null;
    if (row.kind !== 'task') return null;
    return row.tasks.find(({kind, state}) => kind === 'execute' && state === 'done')?.outputPath ?? null;
}

// Lists only what can be done, in words that say what it affects.
export function buildMenu({title, failing, failingCount, noun, jobs, path}: Selection): Array<MenuItem> {
    const groups: Array<Array<MenuItem>> = [];
    const item = (id: string, label: string): MenuItem => ({type: 'item', id, label});
    const jobWords = (list: Array<JobSummary>) => (list.length === 1 ? 'job' : plural(list.length, 'job'));

    if (failing.length > 0) {
        const what = plural(failingCount, `failing ${noun}`);
        groups.push([item('retry', `Retry ${what}`), item('skip', `Skip ${what}…`)]);
    }
    if (jobs.length > 0) {
        const paused = jobs.filter(job => job.paused);
        const active = jobs.filter(job => !job.paused);
        groups.push([
            ...(active.length > 0 ? [item('pause', `Pause ${jobWords(active)}`)] : []),
            ...(paused.length > 0 ? [item('resume', `Resume ${jobWords(paused)}`)] : []),
            {
                type: 'submenu',
                label: 'Priority',
                items: PRIORITIES.map(([priority, label]) => ({
                    type: 'item',
                    id: `priority:${priority}`,
                    label,
                    checked: jobs.every(job => job.priority === priority),
                })),
            },
        ]);
    }
    if (path) groups.push([item('finder', 'Show in Finder'), item('copy', 'Copy path')]);
    if (jobs.length > 0) groups.push([item('cancel', `Cancel ${jobWords(jobs)}…`)]);
    if (groups.length === 0) groups.push([{type: 'text', label: 'Nothing to do here'}]);
    return [{type: 'text', label: title}, ...groups.flatMap(group => [{type: 'separator'} as const, ...group])];
}
