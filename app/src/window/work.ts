import type {JobSummary, TaskKind, WorkerTask} from '../../../src/client';
import {getFileName, getProject} from './format';

// What Orchestrator calls the task that renders a frame. It has only this one, and doesn't tell the app its name.
export const RENDER_TASK = 'snapshotCanvasArchiveDownloads';
export const SETUP_TASK = 'Make the folder';

export interface Work {
    kind: TaskKind;
    // Where it belongs, from the project down.
    path: Array<string>;
    name: string;
}

// Reads what a worker runs from the task's ID, such as "s1-f12-post-1", "f3" or "pre-1".
export function describeWork({jobId, taskId, label}: WorkerTask, jobs: Array<JobSummary>): Work {
    const [, sequence, frame, step] = /^(?:s(\d+))?-?(?:f(\d+))?-?(.*)$/.exec(taskId)!;
    const kind = step === '' ? 'execute' : step === 'setup' ? 'setup' : 'script';
    const job = jobs.find(({id}) => id === jobId);
    const path = job ? [getProject(job.outputPath), job.name] : [];
    if (sequence && (!job || job.sequenceCount > 1)) path.push(`Sequence ${sequence}`);
    if (frame) path.push(`${sequence ? 'Frame' : 'Still'} ${frame}`);
    // A script's label is such as "script encode.sh for seed1 frame 12".
    const script = getFileName(label.replace(/^script /, '').replace(/ for .*$/, ''));
    return {kind, path: path.filter(Boolean), name: {execute: RENDER_TASK, setup: SETUP_TASK, script}[kind]};
}
