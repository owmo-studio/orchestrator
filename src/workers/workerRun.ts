import fs from 'fs';
import os from 'os';
import path from 'path';
import {callDrive, getDrive, isMounted} from '../common/drives';
import {logProcessEvent} from '../common/logging';
import {findGroupsByEnvironment, killGroup, listProcesses, ProcessInfo, stopProcessTree} from '../common/processGroup';

const RUNS_PATH = path.join(os.tmpdir(), 'owmo-orchestrator');
const WORKER_FILE = 'worker.json';
const PARTIAL_PREFIX = '.capture-';
// macOS deletes temporary files that nobody has touched for three days.
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;
const REMOVE_TIMEOUT_MS = 10 * 1000;
const SCRIPT_MARKER = 'OWMO_ORCHESTRATOR_RUN';

interface WorkerRecord {
    pid: number;
    startedAt: string;
}

// A worker's own folder on the local disk. It holds Chrome profiles, unfinished captures and copies of scripts, and records the
// scripts and partial copies in use, so that the next worker to start on this machine can clear up after a crash.
export class WorkerRun {
    static #current: WorkerRun | undefined;

    private constructor(readonly path: string) {}

    // Outside a worker, such as in a test, the folder is made on first use and has no worker record.
    static get current(): WorkerRun {
        if (!this.#current) {
            fs.mkdirSync(RUNS_PATH, {recursive: true});
            const run = new WorkerRun(fs.mkdtempSync(path.join(RUNS_PATH, 'unregistered-')));
            process.once('exit', () => run.remove());
            this.#current = run;
        }
        return this.#current;
    }

    static async start(runsPath = RUNS_PATH): Promise<WorkerRun> {
        fs.mkdirSync(runsPath, {recursive: true});
        await removeCrashedRuns(runsPath);

        const self = (await listProcesses()).find(({pid}) => pid === process.pid);
        if (!self) throw new Error(`Could not find this worker (pid ${process.pid}) in the process list`);
        const record: WorkerRecord = {pid: self.pid, startedAt: self.startedAt};
        const runPath = fs.mkdtempSync(path.join(runsPath, `worker-${process.pid}-`));
        fs.writeFileSync(path.join(runPath, WORKER_FILE), JSON.stringify(record));
        const run = new WorkerRun(runPath);
        setInterval(() => run.touch(), TOUCH_INTERVAL_MS).unref();
        return (this.#current = run);
    }

    makeChromeProfile(): string {
        return fs.mkdtempSync(path.join(this.path, 'chrome-'));
    }

    makeCaptureDirectory(): string {
        return fs.mkdtempSync(path.join(this.path, 'capture-'));
    }

    // For the files of a job that brings its own.
    makePayloadDirectory(): string {
        return fs.mkdtempSync(path.join(this.path, 'payload-'));
    }

    // For one run of a script and its temporary files.
    makeScriptDirectory(): string {
        return fs.mkdtempSync(path.join(this.path, 'script-'));
    }

    // Returns the name to copy a file under until it's complete.
    trackPartialFile(folder: string): string {
        const partialPath = path.join(folder, `${PARTIAL_PREFIX}${path.basename(this.path)}-${process.hrtime.bigint()}`);
        // Recorded before it exists, so a crash between the two can't leave an unknown file behind.
        fs.writeFileSync(this.#recordPath('partial', path.basename(partialPath)), partialPath);
        return partialPath;
    }

    // Keeps the record if the drive has gone, so a later start can remove the file.
    async removePartialFile(partialPath: string): Promise<void> {
        if (await removeFromDrive(partialPath)) fs.rmSync(this.#recordPath('partial', path.basename(partialPath)), {force: true});
    }

    touch(): void {
        const now = new Date();
        for (const entry of fs.readdirSync(this.path, {recursive: true, withFileTypes: true})) {
            // Chrome looks after its own files.
            if (entry.parentPath.includes('/chrome-')) continue;
            try {
                fs.utimesSync(path.join(entry.parentPath, entry.name), now, now);
            } catch {
                // It was removed in the meantime.
            }
        }
    }

    // Give this to every script, so what it leaves running can be recognised after a crash.
    get scriptEnvironment(): Record<string, string> {
        return {[SCRIPT_MARKER]: path.basename(this.path)};
    }

    // Returns a function that ends the record.
    trackScript(pid: number): () => void {
        const recordPath = this.#recordPath('script', String(pid));
        fs.writeFileSync(recordPath, new Date().toISOString());
        return () => fs.rmSync(recordPath, {force: true});
    }

    remove(): void {
        removeRunFolder(this.path, {keepRecords: readRecords(this.path, 'partial').length > 0});
    }

    #recordPath(kind: 'partial' | 'script', name: string): string {
        const directory = path.join(this.path, kind);
        fs.mkdirSync(directory, {recursive: true});
        return path.join(directory, name);
    }
}

async function removeCrashedRuns(runsPath: string): Promise<void> {
    const processes = await listProcesses();
    for (const name of fs.readdirSync(runsPath)) {
        const runPath = path.join(runsPath, name);
        const record = readWorkerRecord(runPath);
        // Without a record the run may still be starting, so leave it alone.
        if (!record || processes.some(({pid, startedAt}) => pid === record.pid && startedAt === record.startedAt)) continue;
        try {
            const removed = await removeCrashedRun(runPath, processes);
            logProcessEvent({event: 'worker.crash_cleanup', data: {runPath, ...removed}});
            console.log(`Cleaned up after a worker that crashed (pid ${record.pid})`);
        } catch (err) {
            // Another worker's leftovers should never stop this one.
            console.warn(`Could not finish cleaning up after a crashed worker (${runPath}):`, err);
        }
    }
}

function readWorkerRecord(runPath: string): WorkerRecord | undefined {
    try {
        return JSON.parse(fs.readFileSync(path.join(runPath, WORKER_FILE), 'utf-8')) as WorkerRecord;
    } catch {
        return undefined;
    }
}

function readRecords(runPath: string, kind: 'partial' | 'script'): Array<{name: string; recordPath: string}> {
    const directory = path.join(runPath, kind);
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory).map(name => ({name, recordPath: path.join(directory, name)}));
}

async function removeCrashedRun(runPath: string, processes: Array<ProcessInfo>) {
    const chromeGroups = findChromeGroups(processes, runPath);
    for (const groupId of chromeGroups) await killGroup(groupId);

    const scripts: Array<number> = [];
    const markedGroups = await findGroupsByEnvironment(`${SCRIPT_MARKER}=${path.basename(runPath)}`);
    for (const {name, recordPath} of readRecords(runPath, 'script')) {
        const id = Number(name);
        // A later process can be given the same ID, but it can't have started before this record was made.
        // Once the script itself has ended, only the marker shows that a group is still this one.
        const recordedAt = Date.parse(fs.readFileSync(recordPath, 'utf-8'));
        const leader = processes.find(({pid}) => pid === id);
        if (leader ? Date.parse(`${leader.startedAt} UTC`) <= recordedAt : markedGroups.includes(id)) {
            await stopProcessTree(id);
            scripts.push(id);
        }
        fs.rmSync(recordPath, {force: true});
    }

    let missingDrive = false;
    const partialFiles: Array<string> = [];
    for (const {recordPath} of readRecords(runPath, 'partial')) {
        const partialPath = fs.readFileSync(recordPath, 'utf-8');
        if (!path.basename(partialPath).startsWith(PARTIAL_PREFIX)) continue;
        if (!(await removeFromDrive(partialPath))) {
            missingDrive = true;
            continue;
        }
        fs.rmSync(recordPath, {force: true});
        partialFiles.push(partialPath);
    }

    removeRunFolder(runPath, {keepRecords: missingDrive});
    return {chromeGroups, scripts, partialFiles, missingDrive};
}

// Partial copies on a missing drive keep their records, so a later start can remove them.
function removeRunFolder(runPath: string, {keepRecords}: {keepRecords: boolean}): void {
    if (!keepRecords) return fs.rmSync(runPath, {recursive: true, force: true});
    for (const name of fs.readdirSync(runPath)) {
        if (name !== WORKER_FILE && name !== 'partial') fs.rmSync(path.join(runPath, name), {recursive: true, force: true});
    }
}

// Returns false if the drive is missing or doesn't answer. A file whose folder was deleted is gone too.
async function removeFromDrive(target: string): Promise<boolean> {
    const drive = getDrive(target);
    const isAvailable = async () => !drive || (await isMounted(drive));
    try {
        if (!(await isAvailable())) return false;
        await callDrive(() => fs.promises.rm(target, {force: true}), REMOVE_TIMEOUT_MS);
        // If the drive went away just before, the file only seemed to be gone.
        return await isAvailable();
    } catch {
        return false;
    }
}

export function findChromeGroups(processes: Array<ProcessInfo>, profilePath: string): Array<number> {
    const matches = processes.filter(({command}) => command.includes(`--user-data-dir=${profilePath}`));
    return [...new Set(matches.map(({groupId}) => groupId))];
}
