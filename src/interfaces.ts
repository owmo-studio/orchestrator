import type {Tag} from './jobs/types';

export type Frame = number;

export interface RenderFrame {
    uuid: string;
    tag: Tag;
    seed: string;
    // With a payload, only what comes after the address of the server.
    url: string;
    // A zip of the files to host, for a job that brings its own.
    payloadPath?: string;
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
    // Where the file is or, once the job is checked, its name in `files`.
    path: string;
    args?: Array<string>;
}

export interface ScriptConfig {
    // From the set that the job uses.
    name?: string;
    description?: string;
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
    // The text of each script by its file name. Checking a job fills this in, so its workers don't need the files.
    files?: Record<string, string>;
}

// What a worker shows about a task, besides the work itself.
export interface TaskOrigin {
    jobId: string;
    jobName: string;
    taskId: string;
    // From 1.
    run: number;
}

// What a script can read by name. One that doesn't apply is an empty text.
export type ScriptVariables = Record<'EVENT' | 'WHEN' | 'SEED' | 'WIDTH' | 'HEIGHT' | 'PADDING' | 'FRAMERATE' | 'COUNT' | 'FRAME', string>;

export interface ScriptExec {
    // What it runs for, such as "seed frame 57". Empty when that is the whole job.
    label: string;
    // Its file name, such as "encode.sh".
    name: string;
    text: string;
    args: Array<string>;
    variables: ScriptVariables;
    execPath: string;
}
