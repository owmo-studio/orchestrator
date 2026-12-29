import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import type {JobSummary, Priority} from '../../../src/client';
import type {Change, Connection, SkipPreview} from '../shared/api';
import {buildMenu, describeSelection, type Selection} from './actions';
import {api, messageOf} from './api';
import {Details} from './Details';
import {Dialog, DialogList} from './Dialog';
import {plural} from './format';
import {filterJobs, NO_FILTERS, type Filters} from './filter';
import {FilterMenus} from './FilterMenus';
import {buildCrew} from './issues';
import {JobLoader, type Wanted} from './jobLoader';
import {JobTree} from './JobTree';
import {NOTHING, type Selected} from './selection';
import {nextSort, sortJobs, type Sort} from './sort';
import {ServerDialog} from './ServerDialog';
import {isUniform} from './strip';
import {buildRows, describeJobs, findOpenLists, type JobData} from './tree';
import {usePoller} from './usePoller';
import {Workers} from './Workers';

const JOBS_EVERY_MS = 3000;
const FINISHED_EVERY_MS = 10_000;
const WORKERS_EVERY_MS = 5000;
// The window says so when what it shows is older than this and the answer is still on its way.
const OLD_AFTER_MS = 15_000;

const listQueue = () => api.listJobs(false);
const listFinished = async () => (await api.listJobs(true)).filter(({finishedAt}) => finishedAt);
const listWorkers = () => api.listWorkers();

type View = 'queue' | 'finished' | 'workers';
type Question = {type: 'skip'; previews: Array<SkipPreview>} | {type: 'cancel'; jobs: Array<JobSummary>};

export function App({connection, onConnection}: {connection: Connection; onConnection: (connection: Connection) => void}) {
    const [view, setView] = useState<View>('queue');
    const [query, setQuery] = useState('');
    const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
    const [allSelected, setAllSelected] = useState<Partial<Record<View, Selected>>>({});
    const [sorts, setSorts] = useState<Partial<Record<View, Sort | null>>>({});
    const [allFilters, setAllFilters] = useState<Partial<Record<View, Filters>>>({});
    const [question, setQuestion] = useState<Question>();
    const [notice, setNotice] = useState<string>();
    const [isBusy, setIsBusy] = useState(false);
    const [isChoosingServer, setIsChoosingServer] = useState(!connection.address);
    const [data, setData] = useState<Record<string, JobData>>({});
    const [loader] = useState(() => new JobLoader(api, setData));

    const isConnected = connection.address !== null;
    const isFinished = view === 'finished';
    // Each list stays in memory, so switching shows the last known one at once while a new one is on its way.
    const queue = usePoller(listQueue, JOBS_EVERY_MS, isConnected && !isFinished);
    const finished = usePoller(listFinished, FINISHED_EVERY_MS, isConnected && isFinished);
    const polledWorkers = usePoller(listWorkers, WORKERS_EVERY_MS, isConnected);
    const polledJobs = isFinished ? finished : queue;
    const {value: jobs} = polledJobs;
    const {value: workers} = polledWorkers;
    // So that Closed has something to show the first time too.
    const {refresh: loadFinished} = finished;
    useEffect(() => {
        if (isConnected) loadFinished();
    }, [isConnected, loadFinished]);
    const now = useClock();
    const selected = allSelected[view] ?? NOTHING;
    const setSelected = (next: Selected) => setAllSelected({...allSelected, [view]: next});
    const sort = sorts[view] ?? null;
    const filters = allFilters[view] ?? NO_FILTERS;
    const jobRows = useMemo(() => describeJobs({jobs: jobs ?? [], data, workers, now}), [jobs, data, workers, now]);
    const shown = useMemo(() => sortJobs(filterJobs(jobRows, filters, query), sort), [jobRows, filters, query, sort]);
    const shownJobs = useMemo(() => shown.map(({job}) => job), [shown]);
    const rows = useMemo(() => buildRows(shown, {data, workers, open, now}), [shown, data, workers, open, now]);
    const selectedRows = rows.filter(({key}) => selected.keys.has(key));

    // As text, so the same tasks don't count as a change.
    const runningKey = (workers ?? [])
        .flatMap(worker => worker.running)
        .map(({jobId, taskId}) => `${jobId} ${taskId}`)
        .sort()
        .join('\n');
    const crew = buildCrew(workers);
    // Without any worker nothing answers, and every job has the same issue.
    const lacksScripts = crew !== undefined && !crew.isEmpty && !crew.hasScripts;
    const selectedJobs = [...new Set(selectedRows.map(({jobId}) => jobId))].join();
    useEffect(() => {
        const runningTasks = runningKey.split('\n');
        const isInUse = new Set(selectedJobs.split(','));
        const wanted = (jobs ?? [])
            .map((job): Wanted => {
                const isOpen = open.has(job.id);
                const needsImage = isInUse.has(job.id);
                const needsDetails = isOpen || needsImage;
                const running = runningTasks.filter(id => id.startsWith(`${job.id} `)).join();
                // A closed row shows where its frames are while it's in the queue. Later it only shows how many there are.
                const {done, failing, skipped} = job.frames;
                const isPartial = !isUniform(job.frames) && (running !== '' || done + failing + skipped > 0);
                // Whether a job has scripts is only known from its details, and only matters when no worker runs those.
                const needsPlaces = needsDetails || (!job.finishedAt && (isPartial || lacksScripts));
                return {
                    job,
                    needsDetails,
                    needsImage,
                    needsPlaces,
                    needsStart: job.finishedAt !== null,
                    running,
                    lists: isOpen ? findOpenLists(job.id, open) : [],
                };
            })
            .filter(({needsPlaces, needsStart}) => needsPlaces || needsStart)
            // What you look at comes first.
            .sort((a, b) => Number(b.needsDetails) - Number(a.needsDetails));
        void loader.load(wanted);
    }, [loader, jobs, open, selectedJobs, runningKey, lacksScripts]);

    useEffect(() => window.orchestrator.onChangeServer(() => setIsChoosingServer(true)), []);

    // A row that is hidden must not stay selected, or it would be again once it shows.
    function filter(next: Filters, nextQuery = query) {
        setAllFilters({...allFilters, [view]: next});
        setQuery(nextQuery);
        setSelected(NOTHING);
    }

    async function apply(change: Change) {
        setQuestion(undefined);
        setIsBusy(true);
        try {
            const {failed, warning} = await api.change(change);
            const problems = failed.map(({jobId, message}) => `${jobs?.find(({id}) => id === jobId)?.name ?? jobId}: ${message}`);
            setNotice([...problems, ...(warning ? [warning] : [])].join('\n') || undefined);
        } catch (err) {
            setNotice(messageOf(err));
        }
        setIsBusy(false);
        loader.expire();
        polledJobs.refresh();
    }

    async function act(id: string, {failing, jobs: chosen, path}: Selection) {
        const jobIds = chosen.map(job => job.id);
        const [name, priority] = id.split(':');
        if (name === 'retry') await apply({type: 'retry', tasks: failing});
        if (name === 'pause') await apply({type: 'pause', jobIds: chosen.filter(({paused}) => !paused).map(job => job.id)});
        if (name === 'resume') await apply({type: 'resume', jobIds: chosen.filter(({paused}) => paused).map(job => job.id)});
        if (name === 'priority') await apply({type: 'priority', jobIds, priority: priority as Priority});
        if (name === 'cancel') setQuestion({type: 'cancel', jobs: chosen});
        if (name === 'finder') await api.showInFinder(path!);
        if (name === 'copy') await api.copyText(path!);
        if (name === 'skip') {
            const previews = await api.previewSkip(failing);
            if (previews.length > 0) setQuestion({type: 'skip', previews});
            else setNotice('Nothing is failing any more.');
        }
    }

    async function openMenu({keys}: Selected) {
        const selection = describeSelection(
            rows.filter(({key}) => keys.has(key)),
            shownJobs,
            data,
        );
        try {
            const id = await api.showMenu(buildMenu(selection));
            if (id) await act(id, selection);
        } catch (err) {
            setNotice(messageOf(err));
        }
    }

    const error = polledJobs.error ?? polledWorkers.error;
    const isOld = [polledJobs, polledWorkers].some(({isAsking, answeredAt}) => isAsking && answeredAt && now.getTime() - answeredAt > OLD_AFTER_MS);
    return (
        <div className="flex h-full flex-col">
            <header className="flex h-12 flex-none items-center gap-6 border-b border-white/10 px-4">
                <nav aria-label="Views" className="flex h-full gap-5">
                    <Tab isOn={view === 'queue'} onClick={() => setView('queue')}>
                        Active
                    </Tab>
                    <Tab isOn={view === 'finished'} onClick={() => setView('finished')}>
                        Closed
                    </Tab>
                    <Tab isOn={view === 'workers'} onClick={() => setView('workers')}>
                        Workers
                    </Tab>
                </nav>
                {connection.environment === 'test' && (
                    <span className="rounded bg-amber-400/15 px-2 py-0.5 text-xs font-medium text-amber-300">Test server</span>
                )}
                <span className="flex-1" />
                {view !== 'workers' && <FilterMenus key={view} jobs={jobRows} filters={filters} onChange={filter} />}
                {view !== 'workers' && (
                    <input
                        type="search"
                        aria-label="Find a job or project"
                        placeholder="Find a job or project"
                        className="field w-56"
                        value={query}
                        onChange={event => filter(filters, event.target.value)}
                    />
                )}
            </header>
            {error && <Banner text={`${error}. Trying again.${jobs ? ' What you see may be out of date.' : ''}`} />}
            {notice && <Banner text={notice} onClose={() => setNotice(undefined)} />}
            {view !== 'workers' && shown.length < jobRows.length && (
                <div className="flex flex-none items-center gap-3 border-b border-blue-400/30 bg-blue-500/10 px-4 py-1.5 text-xs text-blue-200">
                    <span>
                        Showing {shown.length} of {plural(jobRows.length, 'job')}
                    </span>
                    <button type="button" className="button" onClick={() => filter(NO_FILTERS, '')}>
                        Show all
                    </button>
                </div>
            )}
            <main className="flex min-h-0 flex-1">
                {view === 'workers' ? (
                    <Workers workers={workers} jobs={jobs ?? []} now={now} />
                ) : (
                    <>
                        <JobTree
                            rows={rows}
                            jobs={shownJobs}
                            open={open}
                            selected={selected}
                            isFinished={isFinished}
                            sort={sort}
                            onSort={column => setSorts({...sorts, [view]: nextSort(sort, column)})}
                            empty={describeEmpty(jobs, isFinished, Boolean(error))}
                            onOpen={(key, isOpen) =>
                                setOpen(last => {
                                    const next = new Set(last);
                                    if (isOpen) next.add(key);
                                    else next.delete(key);
                                    return next;
                                })
                            }
                            onSelect={setSelected}
                            onMenu={next => void openMenu(next)}
                        />
                        <Details rows={selectedRows} jobs={shownJobs} data={data} />
                    </>
                )}
            </main>
            <footer className="flex flex-none justify-between gap-6 border-t border-white/10 bg-[#1b1e24] px-4 py-1.5 text-xs text-zinc-400">
                <span role="status">{isBusy ? 'Making the change…' : isOld ? 'Updating…' : describeWorkers(workers)}</span>
                {view !== 'workers' && <span>Right-click a row for actions</span>}
            </footer>
            {question?.type === 'skip' && (
                <SkipDialog
                    previews={question.previews}
                    jobs={jobs ?? []}
                    onClose={() => setQuestion(undefined)}
                    onConfirm={() => void apply({type: 'skip', tasks: question.previews.map(({jobId, taskIds}) => ({jobId, taskIds}))})}
                />
            )}
            {question?.type === 'cancel' && (
                <Dialog
                    title={`Cancel ${question.jobs.length === 1 ? 'this job' : plural(question.jobs.length, 'job')}?`}
                    confirm={question.jobs.length === 1 ? 'Cancel job' : 'Cancel jobs'}
                    dangerous
                    onClose={() => setQuestion(undefined)}
                    onConfirm={() => void apply({type: 'cancel', jobIds: question.jobs.map(({id}) => id)})}
                >
                    <p>Finished files stay where they are. A cancelled job can’t be started again.</p>
                    <DialogList items={question.jobs.map(({name, frames}) => ({name, text: `${plural(frames.done, 'finished frame')} of ${frames.total}`}))} />
                </Dialog>
            )}
            {isChoosingServer && (
                <ServerDialog
                    connection={connection}
                    onClose={() => setIsChoosingServer(false)}
                    onChosen={next => {
                        setIsChoosingServer(false);
                        onConnection(next);
                    }}
                />
            )}
        </div>
    );
}

function SkipDialog({previews, jobs, onClose, onConfirm}: {previews: Array<SkipPreview>; jobs: Array<JobSummary>; onClose: () => void; onConfirm: () => void}) {
    const count = previews.reduce((sum, {taskIds}) => sum + taskIds.length, 0);
    const items = previews.map(({jobId, taskIds, total, also}) => {
        const more = total - taskIds.length;
        const names = also.slice(0, 5).join('; ') + (more > Math.min(5, also.length) ? ' …' : '');
        return {
            name: jobs.find(({id}) => id === jobId)?.name ?? jobId,
            text: `${plural(taskIds.length, 'failing task')}${more > 0 ? `, and what needs them: ${names}` : ''}`,
        };
    });
    return (
        <Dialog title={`Skip ${plural(count, 'failing task')}?`} confirm="Skip" dangerous onClose={onClose} onConfirm={onConfirm}>
            <p>Their files will be missing, and anything that needs them is skipped too. This can’t be undone.</p>
            <DialogList items={items} />
        </Dialog>
    );
}

function Tab({isOn, onClick, children}: {isOn: boolean; onClick: () => void; children: ReactNode}) {
    return (
        <button
            type="button"
            aria-current={isOn ? 'page' : undefined}
            onClick={onClick}
            className={`border-b-2 px-0.5 text-[13px] ${isOn ? 'border-blue-400 text-white' : 'border-transparent text-zinc-400 hover:text-white'}`}
        >
            {children}
        </button>
    );
}

function Banner({text, onClose}: {text: string; onClose?: () => void}) {
    return (
        <div
            role="alert"
            className="flex flex-none items-start justify-between gap-4 border-b border-red-400/30 bg-red-500/10 px-4 py-2 text-xs whitespace-pre-line text-red-200 select-text"
        >
            <span>{text}</span>
            {onClose && (
                <button type="button" className="button" onClick={onClose}>
                    Dismiss
                </button>
            )}
        </div>
    );
}

function describeEmpty(jobs: Array<JobSummary> | undefined, isFinished: boolean, hasError: boolean): string {
    if (!jobs) return hasError ? '' : 'Loading…';
    if (jobs.length > 0) return 'No jobs match.';
    return isFinished ? 'No jobs are closed yet.' : 'No jobs are active.';
}

function describeWorkers(workers: Parameters<typeof Workers>[0]['workers']): string {
    if (!workers) return '';
    const ready = workers.filter(({state}) => state !== 'lost-contact');
    const lost = workers.length - ready.length;
    if (ready.length === 0) return `No workers are running, so jobs wait and can’t be changed${lost > 0 ? `. ${plural(lost, 'worker')} lost contact` : ''}`;
    const busy = ready.filter(({running}) => running.length > 0).length;
    return `${plural(ready.length, 'worker')} running, ${busy} busy${lost > 0 ? `, ${lost} lost contact` : ''}`;
}

// Times such as "20 s so far" move on without a new answer from the server.
function useClock(): Date {
    const [now, setNow] = useState(() => new Date());
    const timer = useRef<ReturnType<typeof setInterval>>(undefined);
    useEffect(() => {
        timer.current = setInterval(() => setNow(new Date()), 1000);
        return () => clearInterval(timer.current);
    }, []);
    return now;
}
