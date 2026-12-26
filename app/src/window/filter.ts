import {STATE_NAMES, type JobRow, type RowState} from './tree';

// In the order they sort and are listed. What needs you comes first, then what is going on, then what is over.
export const STATES: Array<string> = [
    'attention',
    'failing',
    'rendering',
    'running',
    'waiting',
    'paused',
    'cancelling',
    'failed',
    'cancelled',
    'skipped',
    'done',
] satisfies Array<RowState>;
export const PRIORITIES: Array<string> = ['urgent', 'high', 'normal', 'low'];

// The Mac that takes both runs every dedicated task first, whatever the priority.
export const TAGS: Array<string> = ['dedicated', 'general'];

export type FilterName = 'project' | 'status' | 'tag' | 'priority';
// The chosen values of each. None means that everything shows.
export type Filters = Record<FilterName, ReadonlyArray<string>>;

export const FILTER_NAMES: ReadonlyArray<FilterName> = ['project', 'status', 'tag', 'priority'];
export const NO_FILTERS: Filters = {project: [], status: [], tag: [], priority: []};

const VALUES: Record<FilterName, (item: JobRow) => string> = {
    project: ({row}) => row.project!,
    status: ({row}) => row.state!,
    tag: ({job}) => job.tag,
    priority: ({job}) => job.priority,
};

// A job has to match one choice of every filter, and the words in the search field.
export function filterJobs(jobs: Array<JobRow>, filters: Filters, query: string): Array<JobRow> {
    const words = query.trim().toLowerCase();
    return jobs.filter(
        item =>
            FILTER_NAMES.every(name => filters[name].length === 0 || filters[name].includes(VALUES[name](item))) &&
            `${item.job.name} ${item.row.project}`.toLowerCase().includes(words),
    );
}

export interface Choice {
    value: string;
    label: string;
    count: number;
}

// Lists what the jobs have, and what is chosen even when no job has it any more, so that it can be turned off.
export function listChoices(jobs: Array<JobRow>, filters: Filters, name: FilterName): Array<Choice> {
    const counts = new Map(filters[name].map(value => [value, 0]));
    for (const item of jobs) counts.set(VALUES[name](item), (counts.get(VALUES[name](item)) ?? 0) + 1);
    const order = {project: [...counts.keys()].sort((a, b) => a.localeCompare(b, 'en', {numeric: true})), status: STATES, tag: TAGS, priority: PRIORITIES}[
        name
    ];
    return order.filter(value => counts.has(value)).map(value => ({value, label: nameChoice(name, value), count: counts.get(value)!}));
}

export function nameChoice(name: FilterName, value: string): string {
    if (name === 'status') return STATE_NAMES[value as RowState];
    return name === 'project' ? value : value.charAt(0).toUpperCase() + value.slice(1);
}

export function toggleChoice(filters: Filters, name: FilterName, value: string): Filters {
    const chosen = filters[name];
    return {...filters, [name]: chosen.includes(value) ? chosen.filter(item => item !== value) : [...chosen, value]};
}
