import {DefaultLogger, Runtime, type LogLevel, type LogMetadata} from '@temporalio/worker';
import * as activities from '../activities';
import {withTime} from '../common/logging';

// These show their own failures, in fewer lines.
const TASK_ACTIVITIES: Array<unknown> = [activities.makeOutputDirectory, activities.executeScript, activities.snapshotCanvasArchiveDownloads].map(
    ({name}) => name,
);

// Temporal logs each step of its own work with a long block of details, which buries the jobs.
// Only its warnings show, on one line, and its errors in full.
export class WorkerLogger extends DefaultLogger {
    constructor(logFunction?: ConstructorParameters<typeof DefaultLogger>[1]) {
        super('WARN', logFunction);
    }

    override log(level: LogLevel, message: string, meta?: LogMetadata): void {
        if (level !== 'WARN') return super.log(level, message, meta);
        if (isRoutine(message, meta)) return;
        const cause = meta?.error;
        const error = cause instanceof Error ? cause.message : cause;
        console.warn(withTime(`Warning: ${message}${error ? `: ${error}` : ''}`));
    }
}

// Call this before anything else uses Temporal's worker.
export function installLogger(): void {
    Runtime.install({logger: new WorkerLogger()});
}

function isRoutine(message: string, meta?: LogMetadata): boolean {
    // Expected: only the core queue runs workflows.
    if (message.startsWith('No workflows registered')) return true;
    return message === 'Activity failed' && TASK_ACTIVITIES.includes(meta?.activityType);
}
