import {confirm} from '@inquirer/prompts';
import * as dotenv from 'dotenv';
import {parseArgs} from 'util';
import {getEnvironment} from '../common/environment';
import {getTemporalAddress} from '../common/temporalAddress';
import {splitLines} from '../common/text';
import {MAX_SUSPENDED} from '../constants';
import {Orchestrator} from '../jobs/orchestrator';
import {
    PRIORITIES,
    TASK_STATES,
    type FlushResult,
    type JobDetails,
    type JobSummary,
    type Priority,
    type Task,
    type TaskState,
    type WorkerStatus,
} from '../jobs/types';

dotenv.config({quiet: true});

const USAGE = `Usage: npm run jobs -- <command>

  list [--all]                    open jobs in the order they run. --all adds finished ones
  view <job>                      one job, with what needs attention and what is running
  tasks <job> [--state <state>] [--sequence <number>] [--limit <count>] [--offset <count>]
  retry <job> [task ...]          run suspended tasks again. Every one, unless you name some
  skip <job> [task ...]           carry on without suspended tasks. This can't be undone
  cancel <job>                    stop a job for good, and keep the files it finished
  pause <job>                     let running tasks finish, and start no more
  resume <job>
  priority <job> <${PRIORITIES.join('|')}>
  flush                           hand out the places in line again, most important job first
  workers                         every worker, with its drive, its work and when it was last seen

The start of a job's ID is enough. Task states: ${TASK_STATES.join(', ')}.
--json prints plain data instead of text. --yes skips the question before skip and cancel.
These are the jobs on the production server. Use "npm run jobs:test" for the test server.`;

async function run() {
    const {values: options, positionals} = parseArgs({
        allowPositionals: true,
        options: {
            all: {type: 'boolean', default: false},
            json: {type: 'boolean', default: false},
            yes: {type: 'boolean', default: false},
            help: {type: 'boolean', default: false},
            state: {type: 'string', multiple: true},
            sequence: {type: 'string'},
            limit: {type: 'string'},
            offset: {type: 'string'},
        },
    });
    const [command = 'list', jobArgument, ...rest] = positionals;
    if (options.help) return console.log(USAGE);
    if (!['list', 'workers', 'flush', 'view', 'tasks', 'retry', 'skip', 'cancel', 'pause', 'resume', 'priority'].includes(command))
        throw new UsageError(`Unknown command "${command}"`);
    if (!['list', 'workers', 'flush'].includes(command) && !jobArgument) throw new UsageError(`"${command}" needs a job`);

    const print = (data: unknown, text: string) => console.log(options.json ? JSON.stringify(data, null, 2) : text);
    const orchestrator = await Orchestrator.connect(getTemporalAddress());
    try {
        if (command === 'list') {
            const jobs = await orchestrator.listJobs({finished: options.all});
            return print(jobs, jobs.length > 0 ? formatJobs(jobs) : `There are no open jobs on the ${getEnvironment()} server.`);
        }
        if (command === 'workers') {
            const workers = await orchestrator.listWorkers();
            return print(workers, workers.length > 0 ? formatWorkers(workers) : `No workers are running on the ${getEnvironment()} server.`);
        }
        if (command === 'flush') {
            const flushed = await orchestrator.flush();
            return print(flushed, formatFlush(flushed));
        }
        const id = await orchestrator.findJobId(jobArgument);
        if (command === 'view') {
            const job = await orchestrator.getJob(id);
            return print(job, formatJob(job));
        }
        if (command === 'tasks') {
            const page = await orchestrator.listTasks(id, {
                states: options.state?.map(parseState),
                sequence: parseCount('sequence', options.sequence),
                limit: parseCount('limit', options.limit),
                offset: parseCount('offset', options.offset),
            });
            return print(page, `${formatTasks(page.tasks)}\n${page.tasks.length} of ${page.total} tasks`);
        }

        const taskIds = rest.length > 0 && command !== 'priority' ? rest : undefined;
        if (command === 'retry') {
            const tasks = await orchestrator.retry(id, taskIds);
            return print({id, tasks}, tasks.length > 0 ? `Retrying ${tasks.join(', ')}` : 'Nothing is suspended.');
        }
        if (command === 'skip') {
            const {suspended} = await orchestrator.getJob(id);
            const chosen = taskIds ?? suspended.map(task => task.id);
            if (chosen.length === 0) return print({id, tasks: []}, 'Nothing is suspended.');
            const question = `Skip ${chosen.join(', ')}? The output will be missing, and this can't be undone.`;
            if (!options.yes && !(await confirm({message: question, default: false}, {output: process.stderr}))) return;
            const tasks = await orchestrator.skip(id, chosen);
            return print({id, tasks}, `Skipped ${tasks.join(', ')}`);
        }
        if (command === 'cancel') {
            const question = "Cancel this job? Its finished files are kept, but it can't be started again.";
            if (!options.yes && !(await confirm({message: question, default: false}, {output: process.stderr}))) return;
            await orchestrator.cancel(id);
            return print({id}, 'Cancelled. Tasks that are running stop within a few seconds.');
        }
        if (command === 'pause') {
            await orchestrator.pause(id);
            return print({id}, 'Paused. Tasks that already have a spot will finish.');
        }
        if (command === 'resume') {
            await orchestrator.resume(id);
            return print({id}, 'Resumed.');
        }
        const priority = rest[0];
        if (!isPriority(priority)) throw new UsageError(`Priority must be ${PRIORITIES.join(', ')}`);
        await orchestrator.setPriority(id, priority);
        print({id, priority}, `Priority is now ${priority}.`);
    } finally {
        await orchestrator.close();
    }
}

class UsageError extends Error {}

function isPriority(value: string | undefined): value is Priority {
    return PRIORITIES.includes(value as Priority);
}

function parseState(value: string): TaskState {
    if (!TASK_STATES.includes(value as TaskState)) throw new UsageError(`Unknown state "${value}". States: ${TASK_STATES.join(', ')}`);
    return value as TaskState;
}

function parseCount(name: string, value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) throw new UsageError(`--${name} must be a whole number`);
    return Number(value);
}

function formatTable(rows: Array<Array<string>>): string {
    const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)));
    return rows
        .map(row =>
            row
                .map((cell, column) => cell.padEnd(widths[column]))
                .join('  ')
                .trimEnd(),
        )
        .join('\n');
}

function formatFrames({frames}: JobSummary): string {
    const skipped = frames.skipped > 0 ? ` (${frames.skipped} skipped)` : '';
    return `${frames.done}/${frames.total}${skipped}`;
}

function formatTime(time: string | null): string {
    return time ? new Date(time).toLocaleString() : '';
}

function formatJobs(jobs: Array<JobSummary>): string {
    const rows = jobs.map(job => [
        job.id.slice(0, 8),
        job.name,
        job.status + (job.paused && job.status !== 'paused' ? ' (paused)' : ''),
        job.priority,
        formatFrames(job),
        job.suspendedTasks > 0 ? `${job.suspendedTasks}` : '',
        formatTime(job.submittedAt),
    ]);
    return formatTable([['JOB', 'NAME', 'STATUS', 'PRIORITY', 'FRAMES', 'SUSPENDED', 'SUBMITTED'], ...rows]);
}

// The first line says what failed, and the last usually why.
function formatError(error: string | null): string {
    const lines = splitLines(error ?? '');
    const [first = '', last = ''] = [lines[0], lines.length > 1 ? lines.at(-1) : ''];
    return [first, last]
        .filter(Boolean)
        .map(line => line.slice(0, 120))
        .join(' … ');
}

function formatTasks(tasks: Array<Task>): string {
    if (tasks.length === 0) return '';
    const rows = tasks.map(task => [
        task.id,
        task.label,
        withWaiting(task.state, task.waitingFor),
        `${task.runs}`,
        task.machine ?? '',
        formatError(task.error),
    ]);
    return formatTable([['TASK', 'WORK', 'STATE', 'RUNS', 'MACHINE', 'LAST ERROR'], ...rows]);
}

function withWaiting(text: string, waitingFor: string | null): string {
    return waitingFor ? `${text}, waiting for ${waitingFor}` : text;
}

function formatFlush({released, given}: FlushResult): string {
    if (released === 0) return 'Nothing was waiting for a worker, so there was nothing to flush.';
    const rows = given.map(({id, name, priority, tasks}) => [id.slice(0, 8), name, priority, String(tasks)]);
    return `Flushed ${released} waiting ${released === 1 ? 'task' : 'tasks'}. Next in line:\n\n${formatTable([['JOB', 'NAME', 'PRIORITY', 'TASKS'], ...rows])}`;
}

function formatWorkers(workers: Array<WorkerStatus>): string {
    const rows = workers.map(worker => [
        worker.machine,
        worker.profile,
        worker.state === 'waiting-for-drive' ? `waiting for drive ${worker.waitingFor}` : worker.state.replace('-', ' '),
        worker.version,
        worker.running.map(({label, waitingFor}) => withWaiting(label, waitingFor)).join('; '),
        formatTime(worker.lastSeenAt),
    ]);
    return formatTable([['MACHINE', 'PROFILE', 'STATE', 'VERSION', 'RUNNING', 'LAST SEEN'], ...rows]);
}

function formatJob(job: JobDetails): string {
    const lines = [
        `${job.name} (${job.id})`,
        `Status:    ${job.status}${job.paused && job.status !== 'paused' ? ' (paused)' : ''}`,
        `Priority:  ${job.priority}`,
        `Frames:    ${formatFrames(job)}`,
        `Output:    ${job.outputPath}`,
        `Submitted: ${formatTime(job.submittedAt)}, with version ${job.version}`,
    ];
    if (job.suspendedTasks >= MAX_SUSPENDED && !job.finishedAt)
        lines.push('', `${job.suspendedTasks} tasks are suspended, so nothing new starts until you retry or skip some.`);
    if (job.finishedAt) lines.push(`Finished:  ${formatTime(job.finishedAt)}`);
    for (const [title, tasks] of [
        ['Needs attention: retry or skip these', job.suspended],
        ['Running or next', job.active],
        ['Skipped', job.skipped],
    ] as const) {
        if (tasks.length > 0) lines.push('', title, formatTasks(tasks));
    }
    const open = job.sequences.filter(({sequence, status}) => sequence !== null && status !== 'waiting' && status !== 'done');
    if (open.length > 0) {
        const rows = open.map(({sequence, seed, status, frames}) => [`s${sequence}`, seed ?? '', status, `${frames.done}/${frames.total}`]);
        lines.push('', 'Open sequences', formatTable([['SEQUENCE', 'SEED', 'STATUS', 'FRAMES'], ...rows]));
    }
    return lines.join('\n');
}

run().catch(err => {
    if (err instanceof Error && err.name === 'ExitPromptError') {
        console.error('\nNothing was changed.');
        process.exitCode = 130;
        return;
    }
    console.error(err instanceof Error ? err.message : err);
    if (err instanceof UsageError || (err as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')) console.error(`\n${USAGE}`);
    process.exitCode = 1;
});
