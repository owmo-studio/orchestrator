import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import {callDrive} from '../common/drives';
import {WorkerRun} from '../workers/workerRun';

// Long enough for a large payload on a slow network drive.
const COPY_TIMEOUT_MS = 10 * 60 * 1000;

interface Copy {
    jobId: string;
    folder: string;
    // How many frames use it now.
    users: number;
}

// The unpacked files of this worker's jobs, by the path of their payload. A job's frames share one copy.
const copies = new Map<string, Copy>();

// Unpacks a job's files if this worker doesn't have them yet, and keeps them at least until `work` has ended.
export async function withPayload<T>(payloadPath: string, jobId: string, signal: AbortSignal, work: (folder: string) => Promise<T>): Promise<T> {
    const copy = copies.get(payloadPath) ?? {jobId, folder: await unpack(payloadPath, signal), users: 0};
    copies.set(payloadPath, copy);
    copy.users++;
    try {
        return await work(copy.folder);
    } finally {
        copy.users--;
    }
}

// Deletes the copies of jobs that have ended.
export async function removeUnusedPayloads(isJobOpen: (jobId: string) => Promise<boolean>): Promise<void> {
    for (const [payloadPath, copy] of copies) {
        if (copy.users > 0 || (await isJobOpen(copy.jobId)) || copy.users > 0) continue;
        copies.delete(payloadPath);
        await fs.promises.rm(copy.folder, {recursive: true, force: true});
    }
}

async function unpack(payloadPath: string, signal: AbortSignal): Promise<string> {
    const folder = WorkerRun.current.makePayloadDirectory();
    try {
        const data = await callDrive(() => fs.promises.readFile(payloadPath, {signal}), COPY_TIMEOUT_MS);
        const zip = await JSZip.loadAsync(data);
        for (const file of Object.values(zip.files)) {
            signal.throwIfAborted();
            if (file.dir) continue;
            const target = path.join(folder, file.name);
            await fs.promises.mkdir(path.dirname(target), {recursive: true});
            await fs.promises.writeFile(target, await file.async('nodebuffer'));
        }
        return folder;
    } catch (err) {
        await fs.promises.rm(folder, {recursive: true, force: true});
        signal.throwIfAborted();
        const reason = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'it is gone' : (err as Error).message;
        throw new Error(`Could not open the files of this job in ${payloadPath}: ${reason}`, {cause: err});
    }
}
