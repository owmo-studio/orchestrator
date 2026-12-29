import {useEffect, useState, type ReactNode} from 'react';
import type {JobSummary, Task} from '../../../src/client';
import {describeSelection, findPath} from './actions';
import {api} from './api';
import {formatDate, nameArtwork, plural} from './format';
import {CHUNK_SIZE} from './frameList';
import {getFrameStates, groupByFrame, listKey, STATE_NAMES, type JobData, type Row, type RowState} from './tree';

interface Props {
    rows: Array<Row>;
    jobs: Array<JobSummary>;
    data: Record<string, JobData | undefined>;
}

type Fact = [name: string, value: ReactNode];

export function Details({rows, jobs, data}: Props) {
    return (
        <aside
            aria-label="Details"
            className="flex w-[clamp(270px,23vw,340px)] flex-none flex-col gap-4 overflow-y-auto border-l border-white/10 bg-[#1b1e24] p-4 text-xs select-text"
        >
            {rows.length === 0 && <p className="text-zinc-400">Click a row for its details.</p>}
            {rows.length === 1 && <OneRow key={rows[0].key} row={rows[0]} job={jobs.find(({id}) => id === rows[0].jobId)!} data={data[rows[0].jobId]} />}
            {rows.length > 1 && <ManyRows rows={rows} jobs={jobs} data={data} />}
        </aside>
    );
}

function OneRow({row, job, data}: {row: Row; job: JobSummary; data: JobData | undefined}) {
    const isJob = row.kind === 'job';
    const failing = isJob || row.kind === 'sequence' ? listFailing(row, data) : row.tasks.filter(({state, error}) => error && state !== 'done');
    const image = isJob ? data?.recent?.latestPath : findPath(row, job, data);
    return (
        <>
            <Heading title={row.name} text={isJob ? row.project! : [job.name, row.hint].filter(Boolean).join(', ')} />
            <Errors tasks={failing} />
            {image?.endsWith('.png') && <Preview path={image} />}
            {(row.kind === 'sequence' || row.kind === 'frames') && <FrameMap row={row} data={data} />}
            <Facts
                facts={isJob ? describeJob(row, job, data) : row.kind === 'task' ? describeTasks(row) : describeCounts(row, data, findPath(row, job, data))}
            />
        </>
    );
}

function ManyRows({rows, jobs, data}: Props) {
    const {title, failing, failingCount, noun} = describeSelection(rows, jobs, data);
    const ids = new Set(rows.map(({jobId}) => jobId));
    const tasks = failing.flatMap(({jobId, taskIds}) => (data[jobId]?.details?.failing ?? []).filter(({id}) => taskIds?.includes(id) ?? true));
    const facts: Array<Fact> = [...ids].slice(0, 12).map(id => {
        const own = rows.filter(row => row.jobId === id && row.kind !== 'job').map(({name}) => name);
        return [
            'Selected',
            `${jobs.find(job => job.id === id)?.name ?? ''}${own.length > 0 ? `: ${own.slice(0, 8).join(', ')}${own.length > 8 ? ' …' : ''}` : ''}`,
        ];
    });
    if (failingCount > 0) facts.push(['Failing', plural(failingCount, noun)]);
    return (
        <>
            <Heading title={title} text={ids.size === 1 ? `All in ${jobs.find(({id}) => ids.has(id))?.name}` : `In ${ids.size} jobs`} />
            <Errors tasks={tasks} />
            <Facts facts={facts} />
        </>
    );
}

function listFailing(row: Row, data: JobData | undefined): Array<Task> {
    return (data?.details?.failing ?? []).filter(({sequence}) => row.kind === 'job' || sequence === row.sequence);
}

function Heading({title, text}: {title: string; text: string}) {
    return (
        <div>
            <h2 className="text-sm font-semibold break-words text-zinc-100">{title}</h2>
            <p className="mt-0.5 break-words text-zinc-400">{text}</p>
        </div>
    );
}

// The same problem often stops many frames, so each message shows once.
function Errors({tasks}: {tasks: Array<Task>}) {
    const messages = new Map<string, Array<Task>>();
    for (const task of tasks) if (task.error) messages.set(task.error, [...(messages.get(task.error) ?? []), task]);
    return [...messages].slice(0, 5).map(([message, own]) => (
        <section key={message} aria-label="Error" className="flex flex-col gap-1.5">
            <h3 className="font-semibold text-red-300">{own.length > 1 ? `Same error in ${own.length} tasks` : `Failed ${plural(own[0].failures, 'time')}`}</h3>
            <pre className="max-h-48 overflow-auto font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-zinc-200">{message}</pre>
        </section>
    ));
}

function Facts({facts}: {facts: Array<Fact>}) {
    return (
        <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-x-2.5 gap-y-1.5">
            {facts.map(([name, value], i) => (
                <div key={i} className="contents">
                    <dt className="text-zinc-400">{name}</dt>
                    <dd className="break-words">{value}</dd>
                </div>
            ))}
        </dl>
    );
}

const NO_FRAMES = {total: 0, done: 0, failing: 0, skipped: 0, waiting: 0, active: 0};

function describeCounts({kind, state, frames, sequence, tasks}: Row, data: JobData | undefined, path: string | null): Array<Fact> {
    const {done, failing, skipped, waiting, active} = frames ?? NO_FRAMES;
    // Work that was handed out but that no worker has started counts as waiting.
    const isRendering = (task: Task) => task.kind === 'execute' && task.state === 'running' && (sequence === null || task.sequence === sequence);
    const own = kind === 'frames' ? tasks : (data?.details?.active ?? []);
    const rendering = Math.min(active, own.filter(isRendering).length);
    const counts: Array<[string, number]> = [
        ['Done', done],
        ['Failing', failing],
        ['Rendering', rendering],
        ['Waiting', waiting + active - rendering],
        ['Skipped', skipped],
    ];
    return [
        ['Status', state ? STATE_NAMES[state] : 'Unknown'],
        ...counts.filter(([, count]) => count > 0).map(([name, count]): Fact => [name, plural(count, 'frame')]),
        ...(path ? [['Output', path] satisfies Fact] : []),
    ];
}

function describeJob(row: Row, job: JobSummary, data: JobData | undefined): Array<Fact> {
    const facts = describeCounts(row, data, null);
    if (row.time && !job.finishedAt) facts.push(['Time left', row.time.startsWith('<') ? 'Less than 1 m' : `About ${row.time}`]);
    facts.push(['Submitted', formatDate(job.submittedAt)]);
    if (job.finishedAt) facts.push(['Finished', formatDate(job.finishedAt)]);
    facts.push(['Tag', <span className="capitalize">{job.tag}</span>]);
    facts.push(['Priority', <span className="capitalize">{job.priority}</span>]);
    const definition = data?.details?.definition;
    if (definition) {
        const {width, height, sequence, renderer, scripts, seeds, frameTimeLimitMinutes} = definition;
        facts.push(['Size', `${width} × ${height}${sequence ? `, ${sequence.fps} fps` : ''}`]);
        facts.push(['Frames', sequence ? `${sequence.frames.replaceAll('-', '–')} for ${plural(seeds.length, 'seed')}` : plural(seeds.length, 'still')]);
        facts.push(['Artwork', nameArtwork(renderer)]);
        const names = [scripts?.work, scripts?.sequence, scripts?.frame]
            .flatMap(set => [...(set?.pre ?? []), ...(set?.post ?? [])])
            .map(({path}) => path.split('/').at(-1));
        if (names.length > 0) facts.push(['Scripts', scripts?.name ?? names.join(', ')]);
        if (frameTimeLimitMinutes) facts.push(['Time limit', `${frameTimeLimitMinutes} m for each frame`]);
    }
    facts.push(['Output', job.outputPath], ['Version', job.version]);
    return facts;
}

function describeTasks({state, note, time, tasks}: Row): Array<Fact> {
    const facts: Array<Fact> = [['Status', STATE_NAMES[state!]]];
    if (note) facts.push(['Now', note]);
    if (tasks.length === 0) return facts;
    const machines = new Set(tasks.map(({machine}) => machine).filter(Boolean));
    if (machines.size > 0) facts.push(['Machine', [...machines].join(', ')]);
    if (time) facts.push(['Took', time]);
    const finished = tasks.map(({finishedAt}) => finishedAt).filter(value => value !== null);
    if (finished.length === tasks.length && tasks.length === 1) facts.push([state === 'failing' ? 'Last failed' : 'Finished', formatDate(finished[0])]);
    const path = tasks.length === 1 || new Set(tasks.map(({frame}) => frame)).size === 1 ? tasks.find(({outputPath}) => outputPath)?.outputPath : null;
    if (path) facts.push(['Output', path]);
    return facts;
}

const MAP_COLORS: Record<Task['state'], string> = {
    done: 'bg-blue-400',
    running: 'bg-violet-400',
    failing: 'bg-red-400',
    skipped: 'bg-zinc-500',
    waiting: 'bg-white/10',
    queued: 'bg-white/10',
};
const MAX_MAP = 2000;

function FrameMap({row, data}: {row: Row; data: JobData | undefined}) {
    const view = data?.lists[listKey(row.sequence)]?.view;
    if (!view || !data?.details) return null;
    const {active, failing} = data.details;
    const live = groupByFrame([...active, ...failing].filter(task => row.sequence === null || task.sequence === row.sequence));
    const only = row.kind === 'frames' ? Number(row.key.split('/c').at(-1)) : undefined;
    const chunks = only === undefined ? [...view.chunks.keys()].slice(0, MAX_MAP / CHUNK_SIZE) : [only];
    const names: Partial<Record<Task['state'], RowState>> = {running: 'rendering', queued: 'waiting'};
    const frames = chunks.flatMap(chunk =>
        (getFrameStates(view, chunk, live) ?? []).map((state, i) => ({frame: view.layout.frames[chunk * CHUNK_SIZE + i], state})),
    );
    return (
        <div role="img" aria-label="Every frame, first to last" className="grid grid-cols-[repeat(25,minmax(0,1fr))] gap-0.5">
            {frames.map(({frame, state}) => (
                <span
                    key={frame}
                    title={`Frame ${frame}: ${STATE_NAMES[names[state] ?? (state as RowState)]}`}
                    className={`aspect-square rounded-[2px] ${MAP_COLORS[state]}`}
                />
            ))}
        </div>
    );
}

function Preview({path}: {path: string}) {
    const [image, setImage] = useState<string | null>();
    useEffect(() => {
        let isCurrent = true;
        void api
            .getPreview(path)
            .catch(() => null)
            .then(value => isCurrent && setImage(value));
        return () => {
            isCurrent = false;
        };
    }, [path]);
    if (image === null) return <p className="text-zinc-400">This Mac can’t see the image. The drive may be disconnected.</p>;
    return image ? <img src={image} alt="The saved image" className="max-h-72 w-full rounded-md border border-white/10 bg-black/30 object-contain" /> : null;
}
