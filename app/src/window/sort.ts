import {PRIORITIES, STATES, TAGS} from './filter';
import type {JobRow} from './tree';

export type Column = 'name' | 'project' | 'status' | 'issue' | 'progress' | 'tag' | 'priority' | 'finished' | 'elapsed';

export interface Sort {
    column: Column;
    order: 'ascending' | 'descending';
}

// The first click sorts, the second turns it around, and the third goes back to the order the jobs run in.
export function nextSort(sort: Sort | null, column: Column): Sort | null {
    if (sort?.column !== column) return {column, order: 'ascending'};
    return sort.order === 'ascending' ? {column, order: 'descending'} : null;
}

const VALUES: Record<Column, (item: JobRow) => string | number | null> = {
    name: ({job}) => job.name,
    project: ({row}) => row.project ?? null,
    status: ({row}) => STATES.indexOf(row.state!),
    issue: ({row}) => row.issues.join() || null,
    progress: ({job: {frames}}) => frames.done / Math.max(1, frames.total),
    tag: ({job}) => TAGS.indexOf(job.tag),
    priority: ({job}) => PRIORITIES.indexOf(job.priority),
    elapsed: ({row}) => row.elapsed,
    finished: ({job}) => (job.finishedAt ? Date.parse(job.finishedAt) : null),
};

export function sortJobs<T extends JobRow>(items: Array<T>, sort: Sort | null): Array<T> {
    if (!sort) return items;
    const direction = sort.order === 'ascending' ? 1 : -1;
    // Jobs with the same value keep the order they run in.
    return items
        .map(item => ({item, value: VALUES[sort.column](item)}))
        .sort((a, b) => {
            // What isn't known goes last, whichever way it's sorted.
            if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null);
            const order =
                typeof a.value === 'string' ? a.value.localeCompare(String(b.value), 'en', {numeric: true, sensitivity: 'base'}) : a.value - Number(b.value);
            return order * direction;
        })
        .map(({item}) => item);
}
