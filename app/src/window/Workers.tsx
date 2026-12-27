import type {JobSummary, WorkerStatus, WorkerTask} from '../../../src/client';
import {formatDuration} from './format';

const COLUMNS =
    'grid grid-cols-[minmax(130px,17fr)_minmax(110px,13fr)_minmax(220px,38fr)_minmax(130px,16fr)_minmax(80px,9fr)_minmax(60px,7fr)] items-center gap-4 px-4';

interface Props {
    workers: Array<WorkerStatus> | undefined;
    jobs: Array<JobSummary>;
    now: Date;
}

export function Workers({workers, jobs, now}: Props) {
    return (
        <div role="table" aria-label="Workers" className="min-w-0 flex-1 overflow-auto text-xs">
            <div role="row" className={`${COLUMNS} h-7 border-b border-white/10 bg-[#1b1e24] text-[11px] font-medium text-zinc-400`}>
                {['Worker', 'Status', 'Working on', 'Takes', 'Last seen', 'Version'].map(title => (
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
                    <span role="cell" className="flex flex-col gap-1">
                        {worker.running.map(task => (
                            <span key={`${task.jobId}/${task.taskId}`}>{describeWork(task, jobs)}</span>
                        ))}
                        {worker.running.length === 0 && (
                            <span className="text-zinc-400">{worker.state === 'lost-contact' ? 'It may be asleep, offline or crashed' : 'Nothing'}</span>
                        )}
                    </span>
                    <span role="cell">{describeTags(worker)}</span>
                    <span role="cell">{formatDuration(now.getTime() - Date.parse(worker.lastSeenAt))} ago</span>
                    <span role="cell">{worker.version}</span>
                </div>
            ))}
        </div>
    );
}

function describeWork({jobId, label, waitingFor}: WorkerTask, jobs: Array<JobSummary>): string {
    const job = jobs.find(({id}) => id === jobId)?.name;
    // The worker's own label can start with the job's name already.
    const work = job && !label.startsWith(job) ? `${job}: ${label}` : label;
    return waitingFor ? `${work}, waiting for ${waitingFor}` : work;
}

function describeTags({limits: {execute, script}}: WorkerStatus): string {
    if (execute.length === 0) return 'Scripts only';
    const [first, ...others] = execute;
    return `${first.charAt(0).toUpperCase()}${first.slice(1)}${others.map(tag => `, then ${tag}`).join('')}${script === 0 ? ', no scripts' : ''}`;
}

function WorkerState({state}: {state: WorkerStatus['state']}) {
    const [name, text, dot] = {
        ready: ['Ready', 'text-emerald-300', 'rounded-full bg-emerald-400'],
        stopping: ['Stopping', 'text-amber-300', 'rounded-full bg-amber-400'],
        'lost-contact': ['Lost contact', 'text-red-300', 'rounded-[1px] bg-red-400'],
    }[state];
    return (
        <span className={`inline-flex items-center gap-2 ${text}`}>
            <span aria-hidden className={`size-[7px] ${dot}`} />
            {name}
        </span>
    );
}
