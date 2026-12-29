import type {Orchestrator, Task} from '../../../src/client';
import type {Change, ChangeResult, FailingTasks, SkipPreview} from '../shared/api';

// Frames mostly end in order, so the newest image is one of the last.
const RECENT_FRAMES = 20;
// Tasks that are handed out together can start in any order, so the first in the list isn't always the first to start.
const FIRST_TASKS = 50;

export type Jobs = Pick<Orchestrator, 'getJob' | 'listTasks' | 'retry' | 'skip' | 'previewSkip' | 'pause' | 'resume' | 'cancel' | 'setPriority' | 'flush'>;

export async function getLatestImage(jobs: Jobs, jobId: string, framesDone: number): Promise<string | null> {
    const {tasks} = await jobs.listTasks(jobId, {states: ['done'], offset: Math.max(0, framesDone - RECENT_FRAMES), limit: RECENT_FRAMES * 2});
    const frames = tasks.filter(({kind, finishedAt}) => kind === 'execute' && finishedAt);
    return frames.length === 0 ? null : frames.reduce((a, b) => (b.finishedAt! > a.finishedAt! ? b : a)).outputPath;
}

// When the first script or frame of a job started. Its folder is made as soon as it's submitted, so that doesn't count.
// Null when nothing has finished, or when a job is so long that Orchestrator no longer keeps the times of its first tasks.
export async function getStart(jobs: Jobs, jobId: string): Promise<string | null> {
    const {tasks} = await jobs.listTasks(jobId, {states: ['done'], offset: 0, limit: FIRST_TASKS});
    const starts = tasks.filter(({kind}) => kind !== 'setup').map(({startedAt}) => startedAt);
    return starts.reduce((first, start) => (first === null || start === null ? null : start < first ? start : first), starts[0] ?? null);
}

export async function previewSkip(jobs: Jobs, chosen: Array<FailingTasks>): Promise<Array<SkipPreview>> {
    const previews = await Promise.all(
        chosen.map(async ({jobId, taskIds}) => {
            const ids = taskIds ?? (await jobs.getJob(jobId)).failing.map(({id}) => id);
            if (ids.length === 0) return undefined;
            const {tasks, total} = await jobs.previewSkip(jobId, ids);
            return {jobId, taskIds: ids, total, also: tasks.filter(({id}) => !ids.includes(id)).map(describeTask)};
        }),
    );
    return previews.filter(preview => preview !== undefined);
}

function describeTask({label, kind, sequence, frame}: Task): string {
    const what = kind === 'execute' ? '' : label;
    const where = [sequence === null ? '' : `sequence ${sequence}`, frame === null ? '' : `${sequence === null ? 'still' : 'frame'} ${frame}`];
    return [what, ...where].filter(Boolean).join(', ');
}

export async function change(jobs: Jobs, request: Change): Promise<ChangeResult> {
    const result: ChangeResult = {changed: [], failed: [], warning: null};
    async function each<T extends {jobId: string}>(items: Array<T>, apply: (item: T) => Promise<unknown>) {
        const answers = await Promise.allSettled(items.map(apply));
        for (const [i, answer] of answers.entries()) {
            if (answer.status === 'fulfilled') result.changed.push(items[i].jobId);
            else result.failed.push({jobId: items[i].jobId, message: messageOf(answer.reason)});
        }
    }
    const ids = 'jobIds' in request ? request.jobIds.map(jobId => ({jobId})) : [];
    switch (request.type) {
        case 'retry':
            await each(request.tasks, ({jobId, taskIds}) => jobs.retry(jobId, taskIds ?? undefined));
            break;
        case 'skip':
            await each(request.tasks, ({jobId, taskIds}) => jobs.skip(jobId, taskIds));
            break;
        case 'pause':
            await each(ids, ({jobId}) => jobs.pause(jobId));
            break;
        case 'resume':
            await each(ids, ({jobId}) => jobs.resume(jobId));
            break;
        case 'cancel':
            await each(ids, ({jobId}) => jobs.cancel(jobId));
            break;
        case 'priority':
            await each(ids, ({jobId}) => jobs.setPriority(jobId, request.priority));
            break;
    }
    // Up to ten tasks are handed out already and would still run first. Flushing takes back the ones that haven't started.
    if (result.changed.length > 0 && (request.type === 'pause' || request.type === 'priority')) {
        try {
            await jobs.flush();
        } catch (err) {
            result.warning = `Up to 10 tasks that were already handed out may still run first. ${messageOf(err)}`;
        }
    }
    return result;
}

export function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
