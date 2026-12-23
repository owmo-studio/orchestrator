import {DefaultLogger, Runtime, type LogLevel, type LogMetadata} from '@temporalio/worker';

// Temporal logs every step of starting and stopping a worker, which buries what matters.
// Real warnings, errors and everything a task logs still show.
export class WorkerLogger extends DefaultLogger {
    override log(level: LogLevel, message: string, meta?: LogMetadata): void {
        if (!isRoutine(level, message, meta)) super.log(level, message, meta);
    }
}

// Call this before anything else uses Temporal's worker.
export function installLogger(): void {
    Runtime.install({logger: new WorkerLogger('INFO')});
}

function isRoutine(level: LogLevel, message: string, meta?: LogMetadata): boolean {
    if (meta?.sdkComponent !== 'worker') return false;
    // Expected: only the core queue runs workflows.
    return level === 'INFO' || message.startsWith('No workflows registered');
}
