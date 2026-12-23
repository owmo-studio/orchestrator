import {execFile} from 'child_process';
import {styleText} from 'util';
import type {Environment} from '../common/environment';
import {capitalize, formatFields} from '../common/fields';
import {VERSION} from '../common/version';
import type {JobType} from '../interfaces';
import type {Profile} from './profiles';

const RELEASE_BRANCH = 'main';
const GIT_TIMEOUT_MS = 2000;
const JOB_TYPE_NAMES: Record<JobType, string> = {capture: 'capture', captureHeavy: 'heavy capture', script: 'script'};

export interface CodeState {
    // Undefined when no branch is checked out.
    branch?: string;
    isChanged: boolean;
}

interface Params {
    title: string;
    environment: Environment;
    profile: Profile;
    server?: string;
    outputRoot?: string;
    code?: CodeState;
}

export function getWorkerTitle(environment: Environment, profileName: string): string {
    return `${capitalize(environment)} worker: ${profileName}`;
}

// What a worker shows when it starts, and again each time its terminal is cleared.
export function describeWorker({title, environment, profile, server, outputRoot, code}: Params): string {
    // Testing code that isn't finished is normal, but in production it would render real frames.
    const warning = environment === 'production' && code ? describeUnreleased(code) : undefined;
    return [
        styleText('bold', title),
        formatFields([
            ['Server', server ?? 'Not set'],
            ['Output', outputRoot ?? 'Not set'],
            ['Runs', describeLimits(profile)],
            ['Version', VERSION],
        ]),
        ...(warning ? [styleText('yellow', `  Warning: ${warning}`)] : []),
    ].join('\n');
}

// Undefined when git can't tell, such as in a copy without its history.
export async function readCodeState(directory = __dirname): Promise<CodeState | undefined> {
    const status = await new Promise<string | undefined>(resolve => {
        const args = ['status', '--porcelain', '--branch', '--untracked-files=no'];
        execFile('git', args, {cwd: directory, timeout: GIT_TIMEOUT_MS}, (err, stdout) => resolve(err ? undefined : stdout));
    });
    return status === undefined ? undefined : parseCodeState(status);
}

// The first line is the branch, such as "## main...origin/main". The rest are the files that changed.
export function parseCodeState(status: string): CodeState {
    const [head, ...changes] = status.trimEnd().split('\n');
    const branch = head.replace('## ', '').split('...')[0];
    return {branch: branch.includes(' ') ? undefined : branch, isChanged: changes.length > 0};
}

function describeUnreleased({branch, isChanged}: CodeState): string | undefined {
    const isOnOtherBranch = branch !== undefined && branch !== RELEASE_BRANCH;
    if (isOnOtherBranch) return `this code is from the branch ${branch}${isChanged ? ', with uncommitted changes' : ''}`;
    return isChanged ? 'this code has uncommitted changes' : undefined;
}

function describeLimits(profile: Profile): string {
    const limits = (Object.keys(JOB_TYPE_NAMES) as Array<JobType>)
        .filter(jobType => profile[jobType] > 0)
        .map(jobType => `${profile[jobType]} ${JOB_TYPE_NAMES[jobType]}${profile[jobType] === 1 ? '' : 's'}`);
    return `${limits.join(' and ')} at a time`;
}
