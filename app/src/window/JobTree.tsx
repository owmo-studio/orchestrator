import {useEffect, useRef, useState, type KeyboardEvent, type MouseEvent} from 'react';
import type {FrameCounts, JobSummary, TaskState} from '../../../src/client';
import {formatDuration} from './format';
import {selectOne, selectRange, toggle, type Selected} from './selection';
import type {Column, Sort} from './sort';
import {STATE_COLORS, StateLabel} from './StateLabel';
import {TaskIcon} from './TaskIcon';
import {drawStrip, type Run} from './strip';
import type {Row} from './tree';

const ROW_HEIGHT = 30;
const HEADER_HEIGHT = 28;
// Rows drawn above and below what is in view.
const MARGIN = 10;
// Only the queue has issues. A finished job has none left.
const QUEUE_COLUMNS =
    'grid grid-cols-[minmax(176px,32fr)_minmax(76px,11fr)_minmax(98px,12fr)_minmax(124px,28fr)_minmax(80px,8fr)_minmax(72px,8fr)_minmax(84px,10fr)_36px] items-center';
const FINISHED_COLUMNS =
    'grid grid-cols-[minmax(168px,30fr)_minmax(76px,10fr)_minmax(98px,11fr)_minmax(112px,22fr)_minmax(80px,8fr)_minmax(68px,7fr)_minmax(118px,12fr)_minmax(72px,8fr)_36px] items-center';

interface Props {
    rows: Array<Row>;
    jobs: Array<JobSummary>;
    open: ReadonlySet<string>;
    selected: Selected;
    isFinished: boolean;
    sort: Sort | null;
    empty: string;
    onSort: (column: Column) => void;
    onOpen: (key: string, isOpen: boolean) => void;
    onSelect: (selected: Selected) => void;
    onMenu: (selected: Selected) => void;
}

export function JobTree({rows, jobs, open, selected, isFinished, sort, empty, onSort, onOpen, onSelect, onMenu}: Props) {
    const ref = useRef<HTMLDivElement>(null);
    const [view, setView] = useState({top: 0, height: 900});
    useEffect(() => {
        const element = ref.current!;
        const observer = new ResizeObserver(() => setView({top: element.scrollTop, height: element.clientHeight}));
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    const byId = new Map(jobs.map(job => [job.id, job]));
    const grid = isFinished ? FINISHED_COLUMNS : QUEUE_COLUMNS;
    const columns: Array<[Column, string]> = [
        ['name', 'Job'],
        ['project', 'Project'],
        ['status', 'Status'],
        ['progress', 'Progress'],
        ['tag', 'Tag'],
        ['priority', 'Priority'],
        ...(isFinished
            ? ([
                  ['finished', 'Ended'],
                  ['elapsed', 'Elapsed'],
              ] satisfies Array<[Column, string]>)
            : [['issue', 'Issue'] satisfies [Column, string]]),
    ];
    const choices = rows.filter(({kind}) => kind !== 'message');
    const order = choices.map(({key}) => key);
    // A long sequence can have thousands of rows, so only the ones in view are drawn.
    const first = Math.max(0, Math.floor(view.top / ROW_HEIGHT) - MARGIN);
    const last = Math.ceil((view.top + view.height) / ROW_HEIGHT) + MARGIN;

    const choose = (event: MouseEvent, key: string) => {
        if (event.shiftKey) onSelect(selectRange(selected, key, order));
        else if (event.metaKey || event.ctrlKey) onSelect(toggle(selected, key));
        else onSelect(selectOne(key));
    };
    // The menu is for the whole selection, unless it's opened on something else.
    const openMenu = (event: MouseEvent, key: string) => {
        event.preventDefault();
        event.stopPropagation();
        const next = selected.keys.has(key) ? selected : selectOne(key);
        onSelect(next);
        onMenu(next);
    };
    const handleKey = (event: KeyboardEvent) => {
        const index = selected.focus === null ? -1 : order.indexOf(selected.focus);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const key = order[Math.min(order.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))];
            if (key === undefined) return;
            onSelect(event.shiftKey ? selectRange(selected, key, order) : selectOne(key));
            showRow(
                ref.current!,
                rows.findIndex(row => row.key === key),
            );
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            if (choices[index]?.canOpen) onOpen(choices[index].key, event.key === 'ArrowRight');
        } else if (event.key === 'a' && event.metaKey) onSelect({...selected, keys: new Set(order)});
        else if ((event.key === 'Enter' || event.key === 'ContextMenu') && selected.keys.size > 0) onMenu(selected);
        else return;
        event.preventDefault();
    };

    return (
        <div
            ref={ref}
            role="treegrid"
            aria-label="Jobs"
            aria-multiselectable
            aria-rowcount={rows.length}
            aria-activedescendant={selected.focus ?? undefined}
            tabIndex={0}
            onKeyDown={handleKey}
            onScroll={event => setView({top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight})}
            className="min-w-0 flex-1 overflow-auto text-xs outline-none"
        >
            <div
                role="row"
                className={`${grid} sticky top-0 z-10 border-b border-white/10 bg-[#1b1e24] text-[11px] font-medium text-zinc-400`}
                style={{height: HEADER_HEIGHT}}
            >
                {columns.map(([column, title], i) => {
                    const order = sort?.column === column ? sort.order : undefined;
                    return (
                        <span key={column} role="columnheader" aria-sort={order ?? 'none'} className="h-full min-w-0">
                            <button
                                type="button"
                                tabIndex={-1}
                                className={`flex h-full w-full items-center gap-1 hover:text-white ${i === 0 ? 'pl-4' : 'px-2'} ${order ? 'text-white' : ''}`}
                                onClick={() => onSort(column)}
                            >
                                <span className="truncate">{title}</span>
                                {order && <span aria-hidden>{order === 'ascending' ? '↑' : '↓'}</span>}
                            </button>
                        </span>
                    );
                })}
                <span role="columnheader" aria-label="Actions" />
            </div>
            {rows.length === 0 && <p className="mt-16 text-center text-zinc-400">{empty}</p>}
            <div role="presentation" className="relative" style={{height: rows.length * ROW_HEIGHT}}>
                {rows.slice(first, last).map((row, i) => (
                    <TreeRow
                        key={row.key}
                        row={row}
                        grid={grid}
                        top={(first + i) * ROW_HEIGHT}
                        job={row.kind === 'job' ? byId.get(row.jobId) : undefined}
                        isOpen={open.has(row.key)}
                        isSelected={selected.keys.has(row.key)}
                        onOpen={isOpen => onOpen(row.key, isOpen)}
                        onChoose={event => choose(event, row.key)}
                        onMenu={event => openMenu(event, row.key)}
                    />
                ))}
            </div>
        </div>
    );
}

function showRow(element: HTMLElement, index: number) {
    const top = index * ROW_HEIGHT;
    if (top < element.scrollTop) element.scrollTop = top;
    const bottom = top + ROW_HEIGHT + HEADER_HEIGHT;
    if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight;
}

interface RowProps {
    row: Row;
    grid: string;
    top: number;
    job?: JobSummary;
    isOpen: boolean;
    isSelected: boolean;
    onOpen: (isOpen: boolean) => void;
    onChoose: (event: MouseEvent) => void;
    onMenu: (event: MouseEvent) => void;
}

function TreeRow({row, grid, top, job, isOpen, isSelected, onOpen, onChoose, onMenu}: RowProps) {
    const place = {top, height: ROW_HEIGHT, paddingLeft: 0};
    const indent = {paddingLeft: 12 + row.level * 20};
    if (row.kind === 'message') {
        return (
            <div role="row" className="absolute inset-x-0 flex items-center text-zinc-400" style={place}>
                <span role="gridcell" className="truncate" style={{paddingLeft: indent.paddingLeft + 20}} title={row.name}>
                    {row.name}
                </span>
            </div>
        );
    }
    const isJob = row.kind === 'job';
    return (
        <div
            role="row"
            id={row.key}
            aria-level={row.level + 1}
            aria-expanded={row.canOpen ? isOpen : undefined}
            aria-selected={isSelected}
            className={`group absolute inset-x-0 ${grid} ${isJob ? 'border-t border-white/5' : ''} ${isSelected ? 'bg-[#24487f]' : 'hover:bg-white/5'}`}
            style={place}
            onClick={onChoose}
            onContextMenu={onMenu}
            onDoubleClick={() => row.canOpen && onOpen(!isOpen)}
        >
            {/* Only a job has a project, so other names can use that space too. */}
            <span role="gridcell" aria-colspan={isJob ? 1 : 2} className={`flex min-w-0 items-center ${isJob ? '' : 'col-span-2'}`} style={indent}>
                {row.canOpen ? (
                    <button
                        type="button"
                        tabIndex={-1}
                        aria-label={`${isOpen ? 'Close' : 'Open'} ${row.name}`}
                        className="grid size-5 flex-none place-items-center text-zinc-400 hover:text-white"
                        onClick={event => {
                            event.stopPropagation();
                            onOpen(!isOpen);
                        }}
                        onDoubleClick={event => event.stopPropagation()}
                    >
                        <svg
                            aria-hidden
                            width="10"
                            height="10"
                            viewBox="0 0 12 12"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.7"
                            className={isOpen ? 'rotate-90' : ''}
                        >
                            <path d="M4 2.5 8 6 4 9.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                    </button>
                ) : (
                    <span className="w-5 flex-none" />
                )}
                {row.kind === 'task' && row.tasks.length === 1 && row.tasks[0].kind !== 'setup' && (
                    <span className="mr-2 flex-none">
                        <TaskIcon kind={row.tasks[0].kind} />
                    </span>
                )}
                <span className={`truncate ${isJob ? 'text-[13px] font-medium text-zinc-100' : 'text-zinc-300'}`} title={row.name}>
                    {row.name}
                </span>
                <span className="ml-2 min-w-0 flex-shrink truncate text-[11px] text-zinc-400">{row.hint}</span>
            </span>
            {isJob && (
                <span role="gridcell" className="truncate px-2 text-zinc-300" title={row.project}>
                    {row.project}
                </span>
            )}
            <span role="gridcell" className="truncate px-2">
                {row.state && <StateLabel state={row.state} />}
            </span>
            <span role="gridcell" className="flex min-w-0 items-center gap-2 px-2">
                {row.frames && row.strip && <Strip runs={row.strip} frames={row.frames} />}
                {row.note && (
                    <span className="truncate text-[11px] text-zinc-400" title={row.note}>
                        {row.note}
                    </span>
                )}
            </span>
            <span role="gridcell" className="truncate px-2 capitalize">
                {job?.tag}
            </span>
            <span role="gridcell" className="truncate px-2 capitalize">
                {job?.priority}
            </span>
            {grid === QUEUE_COLUMNS && (
                <span role="gridcell" className="truncate px-2 text-zinc-100" title={row.issues.join(', ')}>
                    {row.issues.join(', ')}
                </span>
            )}
            {grid === FINISHED_COLUMNS && (
                <>
                    <span role="gridcell" className="truncate px-2 tabular-nums">
                        {row.finished}
                    </span>
                    <span role="gridcell" className="truncate px-2 tabular-nums">
                        {row.elapsed !== null && formatDuration(row.elapsed)}
                    </span>
                </>
            )}
            <span role="gridcell">
                <button
                    type="button"
                    tabIndex={-1}
                    aria-label={`Actions for ${row.name}`}
                    aria-haspopup="menu"
                    className={`h-5 w-6 rounded text-sm leading-none hover:bg-white/15 ${isSelected ? '' : 'opacity-0 group-hover:opacity-100'}`}
                    onClick={onMenu}
                    onDoubleClick={event => event.stopPropagation()}
                >
                    ⋯
                </button>
            </span>
        </div>
    );
}

// One failing frame of thousands has to stand out.
const MIN_SIZES: Partial<Record<TaskState, number>> = {running: 3, failing: 5};

// Shows the state of every frame, first to last.
function Strip({runs, frames: {done, total}}: {runs: Array<Run>; frames: FrameCounts}) {
    const parts = drawStrip(runs);
    // What is wider than its share covers its neighbours, and never something that fails.
    const order = (state: TaskState) => MIN_SIZES[state] ?? 0;
    parts.sort((a, b) => order(a.state) - order(b.state));
    return (
        <>
            <span aria-hidden className="relative h-2 min-w-8 flex-1 overflow-hidden rounded-[2px]">
                {parts.map(({state, start, size}) => (
                    <span
                        key={start}
                        data-state={state}
                        className={`absolute inset-y-0 ${STATE_COLORS[state]}`}
                        style={{left: `min(${start * 100}%, 100% - ${order(state)}px)`, width: `${size * 100}%`, minWidth: order(state)}}
                    />
                ))}
            </span>
            <span className="min-w-14 text-right text-[11px] tabular-nums">
                {done}/{total}
            </span>
        </>
    );
}
