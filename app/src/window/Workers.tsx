import type {JobSummary, WorkerStatus, WorkerTask} from '../../../src/client';
import {Fragment} from 'react';
import {formatDuration, listTags} from './format';
import {TaskIcon} from './TaskIcon';
import {describeWork} from './work';

const COLUMNS =
    'grid grid-cols-[minmax(130px,17fr)_minmax(110px,13fr)_minmax(220px,38fr)_minmax(130px,14fr)_minmax(50px,6fr)_minmax(80px,9fr)_minmax(60px,7fr)] items-center gap-4 px-4';

interface Props {
    workers: Array<WorkerStatus> | undefined;
    jobs: Array<JobSummary>;
    now: Date;
}

export function Workers({workers, jobs, now}: Props) {
    return (
        <div role="table" aria-label="Workers" className="min-w-0 flex-1 overflow-auto text-xs">
            <div role="row" className={`${COLUMNS} h-7 border-b border-white/10 bg-[#1b1e24] text-[11px] font-medium text-zinc-400`}>
                {['Worker', 'Status', 'Working on', 'Executes', 'Scripts', 'Last seen', 'Version'].map(title => (
                    <span key={title} role="columnheader">
                        {title}
                    </span>
                ))}
            </div>
            {!workers && <p className="mt-16 text-center text-zinc-400">Loading…</p>}
            {workers?.length === 0 && <p className="mt-16 text-center text-zinc-400">No workers are running. Start one with “npm run worker”.</p>}
            {workers?.map(worker => (
                <div key={worker.id} role="row" className={`${COLUMNS} min-h-9 border-b border-white/5 py-2`}>
                    <span role="cell" className="truncate text-[13px] font-medium text-zinc-100">
                        {worker.machine}
                    </span>
                    <span role="cell">
                        <WorkerState state={worker.state} />
                    </span>
                    <span role="cell" className="flex min-w-0 flex-col gap-1">
                        {worker.running.map(task => (
                            <WorkPath key={`${task.jobId}/${task.taskId}`} task={task} jobs={jobs} />
                        ))}
                        {worker.running.length === 0 && (
                            <span className="text-zinc-400">{worker.state === 'lost-contact' ? 'It may be asleep, offline or crashed' : 'Nothing'}</span>
                        )}
                    </span>
                    <span role="cell">{listTags(worker.limits)}</span>
                    <span role="cell" title="How many scripts it runs at once">
                        {worker.limits.script || '–'}
                    </span>
                    <span role="cell">{formatDuration(now.getTime() - Date.parse(worker.lastSeenAt))} ago</span>
                    <span role="cell">{worker.version}</span>
                </div>
            ))}
        </div>
    );
}

// Such as "entropy › Study › Frame 12 › encode.sh". In a narrow window, a long name gives way before its place does.
function WorkPath({task, jobs}: {task: WorkerTask; jobs: Array<JobSummary>}) {
    const {kind, path, name} = describeWork(task, jobs);
    const waiting = task.waitingFor && `Waiting for ${task.waitingFor}`;
    return (
        <span
            className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-zinc-400"
            title={[[...path, name].join(' › '), waiting].filter(Boolean).join('\n')}
        >
            {path.map((part, i) => (
                <Fragment key={i}>
                    <span className={`max-w-48 flex-none truncate ${i > 0 ? 'text-zinc-300' : ''}`}>{part}</span>
                    <span aria-hidden className="text-zinc-500">
                        ›
                    </span>
                </Fragment>
            ))}
            <TaskIcon kind={kind} />
            <span className="min-w-0 truncate font-medium text-zinc-100">{name}</span>
            {waiting && <span className="truncate">{waiting}</span>}
        </span>
    );
}

function WorkerState({state}: {state: WorkerStatus['state']}) {
    const [name, text, dot] = {
        ready: ['Ready', 'text-emerald-300', 'rounded-full bg-emerald-400'],
        stopping: ['Stopping', 'text-zinc-400', 'rounded-full bg-zinc-500'],
        'lost-contact': ['Lost contact', 'text-red-300', 'rounded-[1px] bg-red-400'],
    }[state];
    return (
        <span className={`inline-flex items-center gap-2 ${text}`}>
            <span aria-hidden className={`size-[7px] ${dot}`} />
            {name}
        </span>
    );
}
