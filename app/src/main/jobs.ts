import type {Orchestrator, Task, TaskFilter} from '../../../src/client';
import type {Change, ChangeResult, FailingTasks, RecentFrames, SkipPreview, TaskList} from '../shared/api';

const PAGE_SIZE = 500;
// Each page makes a worker read the job again, and no one reads this many rows.
const MAX_TASKS = 10_000;
const RECENT_FRAMES = 20;

export type Jobs = Pick<Orchestrator, 'getJob' | 'listTasks' | 'retry' | 'skip' | 'previewSkip' | 'pause' | 'resume' | 'cancel' | 'setPriority' | 'flush'>;

export async function listTasks(jobs: Jobs, jobId: string, sequence: number | null): Promise<TaskList> {
    if (sequence !== null) return readPages(jobs, jobId, {sequence});
    const {definition} = await jobs.getJob(jobId);
    if (!definition.sequence) return readPages(jobs, jobId, {});
    // A job runs its own tasks before and after all of its sequences, so only the ends of the list are needed.
    const {pre = [], post = []} = definition.scripts?.work ?? {};
    const start = await jobs.listTasks(jobId, {limit: 1 + pre.length});
    const end = post.length > 0 ? await jobs.listTasks(jobId, {offset: start.total - post.length, limit: post.length}) : {tasks: []};
    const tasks = [...start.tasks, ...end.tasks];
    return {tasks, total: tasks.length};
}

async function readPages(jobs: Jobs, jobId: string, filter: TaskFilter): Promise<TaskList> {
    const tasks: Array<Task> = [];
    for (;;) {
        const page = await jobs.listTasks(jobId, {...filter, offset: tasks.length, limit: PAGE_SIZE});
        tasks.push(...page.tasks);
        if (page.tasks.length === 0 || tasks.length >= Math.min(page.total, MAX_TASKS)) return {tasks, total: page.total};
    }
}

export async function getRecentFrames(jobs: Jobs, jobId: string, framesDone: number): Promise<RecentFrames> {
    const {tasks} = await jobs.listTasks(jobId, {states: ['done'], offset: Math.max(0, framesDone - RECENT_FRAMES), limit: RECENT_FRAMES * 2});
    const frames = tasks.filter(({kind, startedAt, finishedAt}) => kind === 'execute' && startedAt && finishedAt);
    if (frames.length === 0) return {averageTime: null, latestPath: null};
    const total = frames.reduce((sum, {startedAt, finishedAt}) => sum + Date.parse(finishedAt!) - Date.parse(startedAt!), 0);
    const latest = frames.reduce((a, b) => (b.finishedAt! > a.finishedAt! ? b : a));
    return {averageTime: total / frames.length, latestPath: latest.outputPath};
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
