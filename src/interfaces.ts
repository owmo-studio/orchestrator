import type {Tag} from './jobs/types';

export type Frame = number;

export interface RenderFrame {
    uuid: string;
    tag: Tag;
    seed: string;
    url: string;
    width: number;
    height: number;
    devicePixelRatio: number;
    outputRootPath: string;
    timeout: number;
    frame: {
        fps: number;
        index: Frame;
        padding: number;
        isPadded: boolean;
    };
}

export interface FrameRange {
    start: Frame;
    end: Frame;
}

export interface Script {
    path: string;
    args?: Array<string>;
}

export interface ScriptConfig {
    work?: {
        pre?: Array<Script>;
        post?: Array<Script>;
    };
    sequence?: {
        pre?: Array<Script>;
        post?: Array<Script>;
    };
    frame?: {
        pre?: Array<Script>;
        post?: Array<Script>;
    };
}

// What a worker shows about a task, besides the work itself.
export interface TaskOrigin {
    jobId: string;
    jobName: string;
    taskId: string;
    // From 1.
    run: number;
}

export interface ScriptExec {
    // What it runs for, such as "seed frame 57". Empty when that is the whole job.
    label: string;
    script: Script;
    execPath: string;
    args?: Array<string>;
}
