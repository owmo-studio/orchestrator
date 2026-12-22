import fs from 'fs';
import os from 'os';
import path from 'path';
import {logProcessEvent} from '../common/logging';
import {findGroupsByEnvironment, killGroup, listProcesses, ProcessInfo, stopProcessTree} from '../common/processGroup';

const RUNS_PATH = path.join(os.tmpdir(), 'owmo-orchestrator');
const WORKER_FILE = 'worker.json';
const STAGING_PREFIX = '.capture-';
const SCRIPT_MARKER = 'OWMO_ORCHESTRATOR_RUN';

interface WorkerRecord {
    pid: number;
    startedAt: string;
}

// A worker's own folder. It holds its Chrome profiles, and records the scripts and capture folders in
// use, so that the next worker to start on this machine can clear up after a crash.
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
        return (this.#current = new WorkerRun(runPath));
    }

    makeChromeProfile(): string {
        return fs.mkdtempSync(path.join(this.path, 'chrome-'));
    }

    makeStagingDirectory(outputPath: string): string {
        // Recorded before it exists, so a crash between the two can't leave an unknown folder behind.
        const stagingPath = path.join(outputPath, `${STAGING_PREFIX}${path.basename(this.path)}-${process.hrtime.bigint()}`);
        fs.writeFileSync(this.#recordPath('staging', path.basename(stagingPath)), stagingPath);
        fs.mkdirSync(stagingPath);
        return stagingPath;
    }

    // Keeps the record if the drive has gone, so a later start can remove the folder.
    removeStagingDirectory(stagingPath: string): void {
        if (!fs.existsSync(path.dirname(stagingPath))) return;
        fs.rmSync(stagingPath, {recursive: true, force: true});
        fs.rmSync(this.#recordPath('staging', path.basename(stagingPath)), {force: true});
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
        if (readRecords(this.path, 'staging').length > 0) return;
        fs.rmSync(this.path, {recursive: true, force: true});
    }

    #recordPath(kind: 'staging' | 'script', name: string): string {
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

function readRecords(runPath: string, kind: 'staging' | 'script'): Array<{name: string; recordPath: string}> {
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
    const stagingPaths: Array<string> = [];
    for (const {recordPath} of readRecords(runPath, 'staging')) {
        const stagingPath = fs.readFileSync(recordPath, 'utf-8');
        if (!path.basename(stagingPath).startsWith(STAGING_PREFIX)) continue;
        if (!fs.existsSync(path.dirname(stagingPath))) {
            missingDrive = true;
            continue;
        }
        fs.rmSync(stagingPath, {recursive: true, force: true});
        fs.rmSync(recordPath, {force: true});
        stagingPaths.push(stagingPath);
    }

    // Keep the record of a folder on a missing drive, so a later start can remove it.
    if (!missingDrive) fs.rmSync(runPath, {recursive: true, force: true});
    return {chromeGroups, scripts, stagingPaths, missingDrive};
}

export function findChromeGroups(processes: Array<ProcessInfo>, profilePath: string): Array<number> {
    const matches = processes.filter(({command}) => command.includes(`--user-data-dir=${profilePath}`));
    return [...new Set(matches.map(({groupId}) => groupId))];
}
