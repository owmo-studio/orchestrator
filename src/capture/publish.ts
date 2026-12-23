import {promises as fs} from 'fs';
import path from 'path';
import {callDrive, DriveNotAnswering, getDrive, isFolderAvailable, trackDriveCall} from '../common/drives';
import {pause} from '../common/helpers';
import {WorkerRun} from '../workers/workerRun';

const CHECK_INTERVAL_MS = 2000;
// For trouble other than a missing folder, such as a full drive.
const MAX_ATTEMPTS = 3;
// How often to look at the drive during a long copy.
const COPY_CHECK_INTERVAL_MS = 10_000;
// A copy can stay stuck after its drive went away and came back.
const STUCK_AFTER_MS = 5 * 60 * 1000;

interface Options {
    signal: AbortSignal;
    // Called with the drive or folder that is missing, and with null when it's back.
    onWaiting: (missing: string | null) => void;
    // Rejects if the file isn't wanted any more. Called right before the file gets its final name.
    confirm: () => Promise<void>;
}

interface Copy {
    partial: string;
    // Everything that can still touch the partial file.
    work: Promise<unknown>;
    isStuck: boolean;
}

// Copies a finished file to its place. If the drive or folder is missing, it waits until that returns.
// The file only gets its final name once the whole copy is safely on the drive.
export async function publishFile(source: string, destination: string, options: Options): Promise<void> {
    const {signal, confirm} = options;
    const folder = path.dirname(destination);
    const copies: Array<Copy> = [];
    let missing: string | null = null;
    const setAvailable = (isAvailable: boolean) => {
        const next = isAvailable ? null : (getDrive(folder) ?? folder);
        if (next !== missing) options.onWaiting((missing = next));
    };

    let failures = 0;
    async function prepareRetry(err: unknown, copy: Copy) {
        signal.throwIfAborted();
        if (err instanceof DriveNotAnswering) copy.isStuck = true;
        // A missing drive isn't a failure, however often it happens.
        else if ((await isFolderAvailable(folder)) && ++failures === MAX_ATTEMPTS) throw err;
        await untilAborted(pause(CHECK_INTERVAL_MS, signal), signal);
    }

    try {
        for (;;) {
            while (!(await untilAborted(isFolderAvailable(folder), signal))) {
                setAvailable(false);
                await untilAborted(pause(CHECK_INTERVAL_MS, signal), signal);
            }
            setAvailable(true);

            // A stuck copy can go on at any moment, so the next one needs another name.
            if (copies.at(-1)?.isStuck !== false) copies.push({partial: WorkerRun.current.trackPartialFile(folder), work: Promise.resolve(), isStuck: false});
            const copy = copies.at(-1)!;
            try {
                copy.work = trackDriveCall(() => copyWhole(source, copy.partial));
                if (!(await isFinished(copy, {signal, setAvailable}))) {
                    copy.isStuck = true;
                    continue;
                }
            } catch (err) {
                await prepareRetry(err, copy);
                continue;
            }
            await confirm();
            signal.throwIfAborted();
            try {
                const renaming = trackDriveCall(() => fs.rename(copy.partial, destination));
                copy.work = renaming;
                await untilAborted(
                    callDrive(() => renaming),
                    signal,
                );
                return;
            } catch (err) {
                await prepareRetry(err, copy);
            }
        }
    } finally {
        for (const {partial, work, isStuck} of copies) {
            // A copy that hangs can still write its file later, so this has to come after it.
            const removed = work.catch(() => {}).then(() => WorkerRun.current.removePartialFile(partial));
            if (!isStuck) await untilAborted(removed, signal).catch(() => {});
        }
    }
}

interface CopyOptions {
    signal: AbortSignal;
    setAvailable: (isAvailable: boolean) => void;
}

// False if the copy is stuck: its drive went away and came back, and the file hasn't grown since.
async function isFinished({partial, work}: Copy, {signal, setAvailable}: CopyOptions): Promise<boolean> {
    const ended = new AbortController();
    const eitherSignal = AbortSignal.any([signal, ended.signal]);
    const finished = work.then(() => true);
    let wasAway = false;
    let size = -1;
    let grewAt = 0;
    try {
        for (;;) {
            const paused = pause(COPY_CHECK_INTERVAL_MS, eitherSignal).then(() => false);
            if (await untilAborted(Promise.race([finished, paused]), signal)) return true;

            const isAvailable = await untilAborted(Promise.race([finished, isFolderAvailable(path.dirname(partial))]), signal);
            setAvailable(isAvailable);
            if (!isAvailable) {
                wasAway = true;
                grewAt = 0;
            } else if (wasAway) {
                const newSize = await untilAborted(
                    callDrive(async () => (await fs.stat(partial)).size).catch(() => size),
                    signal,
                );
                if (newSize !== size || !grewAt) grewAt = Date.now();
                size = newSize;
                if (Date.now() - grewAt >= STUCK_AFTER_MS) return false;
            }
        }
    } finally {
        ended.abort();
    }
}

async function copyWhole(source: string, destination: string): Promise<void> {
    await fs.copyFile(source, destination);
    const file = await fs.open(destination, 'r+');
    try {
        await file.sync();
        const [{size}, original] = await Promise.all([file.stat(), fs.stat(source)]);
        if (size !== original.size) throw new Error(`Copied ${size} of ${original.size} bytes to ${path.dirname(destination)}`);
    } finally {
        await file.close();
    }
}

// Work on a drive that has gone can take minutes to fail, so a cancel doesn't wait for it.
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, {once: true});
    });
    try {
        signal.throwIfAborted();
        return await Promise.race([work, aborted]);
    } finally {
        work.catch(() => {});
        signal.removeEventListener('abort', onAbort);
    }
}
