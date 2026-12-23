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

export interface ScriptExec {
    label: string;
    script: Script;
    execPath: string;
    args?: Array<string>;
}
