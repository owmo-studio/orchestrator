import fs from 'fs';
import path from 'path';
import {JOB_TASK_QUEUES} from '../constants';
import type {JobType} from '../interfaces';

// How many of each job type one worker runs at once.
export type Profile = Record<JobType, number>;

export const DEFAULT_PROFILE = 'default';
const PROFILES_PATH = path.join(__dirname, '..', '..', 'worker.profiles.json');

const JOB_TYPES = Object.keys(JOB_TASK_QUEUES) as Array<JobType>;

export function loadProfile(name: string, profilesPath = PROFILES_PATH): Profile {
    let profiles: unknown;
    try {
        profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf-8'));
    } catch (err) {
        throw new Error(`Could not read worker profiles from ${profilesPath}: ${err instanceof Error ? err.message : String(err)}`, {cause: err});
    }
    return parseProfile(name, profiles);
}

export function parseProfile(name: string, profiles: unknown): Profile {
    if (!isObject(profiles)) throw new Error('Worker profiles must be a JSON object of named profiles');
    if (!Object.hasOwn(profiles, name)) {
        throw new Error(`Unknown worker profile "${name}". Available profiles: ${Object.keys(profiles).join(', ')}`);
    }

    const counts = profiles[name];
    if (!isObject(counts)) throw new Error(`Worker profile "${name}" must be an object of job type counts`);

    const profile: Profile = {capture: 0, captureHeavy: 0, script: 0};
    for (const [jobType, count] of Object.entries(counts)) {
        if (!isJobType(jobType)) {
            throw new Error(`Worker profile "${name}" has an unknown job type "${jobType}". Job types: ${JOB_TYPES.join(', ')}`);
        }
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
            throw new Error(`Worker profile "${name}" must set "${jobType}" to a whole number, zero or more`);
        }
        profile[jobType] = count;
    }

    if (JOB_TYPES.every(jobType => profile[jobType] === 0)) {
        throw new Error(`Worker profile "${name}" doesn't run any jobs. Set at least one job type above zero`);
    }
    // Captures share one browser, and its download directory applies to the whole browser.
    if (profile.capture + profile.captureHeavy > 1) {
        throw new Error(
            `Worker profile "${name}" can run only one capture at a time, counting "capture" and "captureHeavy" together. Start another worker to run more`,
        );
    }

    return profile;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJobType(value: string): value is JobType {
    return Object.hasOwn(JOB_TASK_QUEUES, value);
}
