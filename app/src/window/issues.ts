import type {FrameCounts, JobDetails, JobSummary, Tag, Task, WorkerStatus} from '../../../src/client';

// Something in the setup that holds work up without a failure. A row also has the issues of what is inside it.
export type Issue = 'No worker' | 'No drive';

// What the workers that take new tasks can run. Undefined until they are known, so nothing looks wrong before that.
export interface Crew {
    tags: ReadonlySet<Tag>;
    hasScripts: boolean;
    isEmpty: boolean;
}

export function buildCrew(workers: Array<WorkerStatus> | undefined): Crew | undefined {
    if (!workers) return undefined;
    const ready = workers.filter(({state}) => state === 'ready');
    return {
        tags: new Set(ready.flatMap(({limits}) => limits.execute)),
        hasScripts: ready.some(({limits}) => limits.script > 0),
        isEmpty: ready.length === 0,
    };
}

// The only other thing a task waits for is the server, and then nothing here is up to date anyway.
export const needsDrive = ({waitingFor}: {waitingFor: string | null}) => waitingFor !== null && waitingFor !== 'the server';

interface Left {
    frames: boolean;
    scripts: boolean;
}

// `left` is the work that has yet to start, and `running` is what runs now.
export function listIssues(job: JobSummary, crew: Crew | undefined, left: Left, running: Array<{waitingFor: string | null}>): Array<Issue> {
    if (job.finishedAt) return [];
    // A paused job waits on purpose.
    const isWaiting = !job.paused && job.status !== 'cancelling';
    const lacksWorker = crew && ((left.frames && !crew.tags.has(job.tag)) || (left.scripts && !crew.hasScripts));
    return [...(isWaiting && lacksWorker ? ['No worker' as const] : []), ...(running.some(needsDrive) ? ['No drive' as const] : [])];
}

export function findTasksLeft(tasks: Array<Task>, crew: Crew | undefined): Left {
    const left = tasks.filter(({state}) => ['waiting', 'queued', 'failing'].includes(state));
    // Every worker makes folders.
    const isStuck = left.some(({kind}) => kind === 'setup') && crew?.isEmpty === true;
    return {frames: isStuck || left.some(({kind}) => kind === 'execute'), scripts: left.some(({kind}) => kind === 'script')};
}

// The work that is left in many frames, and in the scripts around them if `around` names those.
export function findFramesLeft({total, done, skipped, waiting}: FrameCounts, details: JobDetails | undefined, around: Array<'work' | 'sequence'> = []): Left {
    const scripts = details?.definition.scripts;
    const isLeft = done + skipped < total;
    const count = (list: Array<unknown> | undefined) => list?.length ?? 0;
    return {
        frames: isLeft,
        scripts:
            (isLeft && count(scripts?.frame?.pre) + count(scripts?.frame?.post) > 0) ||
            // Those before the frames are over once any frame has started.
            around.some(name => count(scripts?.[name]?.post) > 0 || (waiting === total && count(scripts?.[name]?.pre) > 0)),
    };
}
