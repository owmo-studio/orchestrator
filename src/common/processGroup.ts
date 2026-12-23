import {execFile} from 'child_process';
import {promisify} from 'util';
import {delay} from './helpers';

const FORCE_STOP_DELAY_MS = 5000;
const POLL_INTERVAL_MS = 50;
const execFileAsync = promisify(execFile);

export interface ProcessInfo {
    pid: number;
    parentPid: number;
    groupId: number;
    // Tells a process apart from a later one that was given the same ID.
    startedAt: string;
    command: string;
}

export async function listProcesses(): Promise<Array<ProcessInfo>> {
    const {stdout} = await execFileAsync('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,lstart=,command='], {
        maxBuffer: 64 * 1024 * 1024,
        env: {...process.env, LC_ALL: 'C', TZ: 'UTC'},
    });
    return stdout.split('\n').flatMap(line => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line);
        if (!match) return [];
        const [pid, parentPid, groupId] = match.slice(1, 4).map(Number);
        return [{pid, parentPid, groupId, startedAt: match[4].replace(/\s+/g, ' '), command: match[5]}];
    });
}

// Finds the groups with a program that has this text in its environment. macOS hides the environment of its own
// programs, such as bash, so a group can be missing here but never wrongly included.
export async function findGroupsByEnvironment(text: string): Promise<Array<number>> {
    const {stdout} = await execFileAsync('ps', ['axeww', '-o', 'pgid=,command='], {maxBuffer: 256 * 1024 * 1024});
    const matches = stdout.split('\n').filter(line => line.includes(text));
    return [...new Set(matches.map(line => Number.parseInt(line, 10)))];
}

type GroupState = 'running' | 'exiting' | 'gone';

// A process started with `detached: true` leads its own group, which its child processes join.
function signalGroup(groupId: number, signal: NodeJS.Signals | 0): GroupState {
    try {
        process.kill(-groupId, signal);
        return 'running';
    } catch (err) {
        const {code} = err as NodeJS.ErrnoException;
        if (code === 'ESRCH') return 'gone';
        // macOS answers EPERM when every process left in the group is already exiting.
        if (code === 'EPERM') return 'exiting';
        throw err;
    }
}

async function waitForGroupExit(groupId: number, timeoutMs: number, signal: NodeJS.Signals | 0): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const state = signalGroup(groupId, signal);
        if (state === 'gone') return true;
        if (Date.now() >= deadline) return state === 'exiting';
        await delay(POLL_INTERVAL_MS);
    }
}

// Programs such as `timeout` start a group of their own, so follow parents as well as groups.
function findGroups(leaderPid: number, processes: Array<ProcessInfo>): Array<number> {
    const groups = new Set([leaderPid]);
    const members = new Set([leaderPid]);
    for (let size = 0; size !== members.size + groups.size;) {
        size = members.size + groups.size;
        for (const {pid, parentPid, groupId} of processes) {
            if (!members.has(parentPid) && !groups.has(groupId)) continue;
            members.add(pid);
            groups.add(groupId);
        }
    }
    return [...groups];
}

export type StopResult = 'already-stopped' | 'stopped' | 'force-stopped';

async function stopGroup(groupId: number, graceMs: number): Promise<StopResult> {
    if (signalGroup(groupId, 'SIGTERM') === 'gone') return 'already-stopped';
    if (await waitForGroupExit(groupId, graceMs, 0)) return 'stopped';
    await killGroup(groupId);
    return 'force-stopped';
}

export async function killGroup(groupId: number): Promise<void> {
    // Repeated, because a process created while the group is being stopped can miss the first one.
    if (!(await waitForGroupExit(groupId, FORCE_STOP_DELAY_MS, 'SIGKILL'))) {
        throw new Error(`Process group ${groupId} is still running after a force-stop`);
    }
}

// Asks a process and everything it started to stop, then force-stops whatever is left.
export async function stopProcessTree(leaderPid: number, graceMs = FORCE_STOP_DELAY_MS): Promise<StopResult> {
    const groups = findGroups(leaderPid, await listProcesses());
    const results = await Promise.all(groups.map(groupId => stopGroup(groupId, graceMs)));
    return (['force-stopped', 'stopped'] as const).find(result => results.includes(result)) ?? 'already-stopped';
}
