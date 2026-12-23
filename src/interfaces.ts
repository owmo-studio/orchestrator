export type Frame = number;
export type CaptureType = 'capture' | 'captureHeavy';
export type JobType = CaptureType | 'script';

export interface RenderFrame {
    uuid: string;
    captureType: CaptureType;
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
    jobName: string;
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
