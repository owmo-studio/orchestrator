import {proxyActivities} from '@temporalio/workflow';
import type * as activities from '../activities';
import {HEARTBEAT_TIMEOUT, JOB_TASK_QUEUES} from '../constants';
import {CaptureType, RenderFrame} from '../interfaces';

function proxyCapture(captureType: CaptureType) {
    return proxyActivities<typeof activities>({
        startToCloseTimeout: '24 hours',
        heartbeatTimeout: HEARTBEAT_TIMEOUT,
        taskQueue: JOB_TASK_QUEUES[captureType],
    });
}

const captures = {
    capture: proxyCapture('capture'),
    captureHeavy: proxyCapture('captureHeavy'),
};

export async function captureFrame(params: RenderFrame): Promise<void> {
    await captures[params.captureType].snapshotCanvasArchiveDownloads(params);
}
