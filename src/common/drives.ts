import {promises as fs} from 'fs';
import path from 'path';

const MOUNTS_PATH = '/Volumes';
// A network drive that has gone away can leave a file call unanswered for minutes, or for good.
const ANSWER_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 30_000;
// Doubles each time, because every call that is never answered keeps one of Node's threads.
const ASK_AGAIN_AFTER_MS = 60_000;

// The drive is missing, or doesn't answer.
export class DriveUnavailable extends Error {
    override name = 'DriveUnavailable';
}

let openCalls = 0;

// Node can't exit while one of these is open.
export function hasOpenDriveCalls(): boolean {
    return openCalls > 0;
}

// Every file call on an output drive goes through this or `callDrive`. They must be asynchronous, because
// a synchronous call on a drive that hangs would freeze the whole worker.
export async function trackDriveCall<T>(work: () => Promise<T>): Promise<T> {
    openCalls++;
    try {
        return await work();
    } finally {
        openCalls--;
    }
}

export async function callDrive<T>(work: () => Promise<T>, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DriveUnavailable(`No answer from the drive after ${timeoutMs / 1000} seconds`)), timeoutMs);
    });
    try {
        return await Promise.race([trackDriveCall(work), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

// The drive a path is on, such as "/Volumes/Renders". Undefined for this Mac's own disk.
export function getDrive(target: string): string | undefined {
    const [, mounts, name] = path.resolve(target).split(path.sep);
    return `/${mounts}` === MOUNTS_PATH && name ? path.join(MOUNTS_PATH, name) : undefined;
}

// A folder left where a drive should be is on the same disk as the folder around it, so it doesn't count.
export async function isMounted(drive: string): Promise<boolean> {
    return ask(`drive ${drive}`, async () => {
        if ((await fs.lstat(drive)).isSymbolicLink()) return true;
        return (await fs.stat(drive)).dev !== (await fs.stat(path.dirname(drive))).dev;
    });
}

// Fails within seconds when this path is on a drive that is missing, so only jobs that need the drive are held up.
export async function requireDrive(target: string): Promise<void> {
    const drive = getDrive(target);
    if (drive && !(await isMounted(drive))) throw new DriveUnavailable(`${drive} is not connected to this machine. Connect it, then retry`);
}

export async function isFolderAvailable(folder: string): Promise<boolean> {
    const drive = getDrive(folder);
    if (drive && !(await isMounted(drive))) return false;
    return ask(`folder ${folder}`, async () => (await fs.stat(folder)).isDirectory());
}

interface Question {
    askedAt: number;
    answer: Promise<boolean>;
}

const unanswered = new Map<string, Array<Question>>();

async function ask(name: string, question: () => Promise<boolean>): Promise<boolean> {
    const open = unanswered.get(name) ?? [];
    const last = open.at(-1);
    const age = last ? Date.now() - last.askedAt : Infinity;
    if (last && age < ASK_AGAIN_AFTER_MS * 2 ** (open.length - 1)) {
        return age < ANSWER_TIMEOUT_MS ? withinTime(last.answer, ANSWER_TIMEOUT_MS - age) : false;
    }

    const asked: Question = {
        askedAt: Date.now(),
        answer: trackDriveCall(question)
            .catch(() => false)
            .finally(() => {
                // The drive answers again, so forget the older questions too.
                unanswered.delete(name);
            }),
    };
    unanswered.set(name, [...open, asked]);
    return withinTime(asked.answer, ANSWER_TIMEOUT_MS);
}

async function withinTime(answer: Promise<boolean>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
        return await Promise.race([answer, timeout]);
    } finally {
        clearTimeout(timer);
    }
}
