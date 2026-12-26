import {useId} from 'react';
import {FILTER_NAMES, listChoices, nameChoice, toggleChoice, type FilterName, type Filters} from './filter';
import type {JobRow} from './tree';

const TITLES: Record<FilterName, string> = {project: 'Project', status: 'Status', tag: 'Tag', priority: 'Priority'};

interface Props {
    jobs: Array<JobRow>;
    filters: Filters;
    onChange: (filters: Filters) => void;
}

export function FilterMenus(props: Props) {
    return (
        <div role="group" aria-label="Filters" className="flex min-w-0 gap-2">
            {FILTER_NAMES.map(name => (
                <FilterMenu key={name} name={name} {...props} />
            ))}
        </div>
    );
}

// It stays open while you choose, and closes when you click somewhere else or press Escape.
function FilterMenu({name, jobs, filters, onChange}: Props & {name: FilterName}) {
    const id = useId();
    const chosen = filters[name];
    const choices = listChoices(jobs, filters, name);
    return (
        <>
            <button
                type="button"
                popoverTarget={id}
                className={`button flex min-w-0 items-center gap-1.5 ${chosen.length > 0 ? 'border-blue-400/60 bg-blue-500/20 text-blue-100' : ''}`}
            >
                <span className="max-w-32 truncate">
                    {TITLES[name]}
                    {chosen.length > 0 && `: ${chosen.length === 1 ? nameChoice(name, chosen[0]) : chosen.length}`}
                </span>
                <svg aria-hidden width="8" height="8" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" className="flex-none">
                    <path d="M2 4l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            </button>
            <div
                id={id}
                popover="auto"
                role="group"
                aria-label={TITLES[name]}
                className="m-0 mt-1 max-h-80 min-w-44 overflow-auto rounded-lg border border-white/10 bg-[#1b2029] p-1 text-xs text-zinc-200 shadow-2xl [position-area:bottom_span-right]"
            >
                {choices.map(({value, label, count}) => (
                    <label key={value} className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-white/10">
                        <input
                            type="checkbox"
                            className="accent-blue-500"
                            checked={chosen.includes(value)}
                            onChange={() => onChange(toggleChoice(filters, name, value))}
                        />
                        <span className="flex-1">{label}</span>
                        <span className="text-zinc-400 tabular-nums">{count}</span>
                    </label>
                ))}
                {choices.length === 0 && <p className="px-2 py-1.5 text-zinc-400">No jobs</p>}
            </div>
        </>
    );
}
