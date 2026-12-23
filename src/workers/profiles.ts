import fs from 'fs';
import path from 'path';
import {TAGS, type Tag, type WorkerLimits} from '../jobs/types';

export const DEFAULT_PROFILE = 'default';
const PROFILES_PATH = path.join(__dirname, '..', '..', 'worker.profiles.json');

export function loadProfile(name: string, profilesPath = PROFILES_PATH): WorkerLimits {
    let profiles: unknown;
    try {
        profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf-8'));
    } catch (err) {
        throw new Error(`Could not read worker profiles from ${profilesPath}: ${err instanceof Error ? err.message : String(err)}`, {cause: err});
    }
    return parseProfile(name, profiles);
}

export function parseProfile(name: string, profiles: unknown): WorkerLimits {
    if (!isObject(profiles)) throw new Error('Worker profiles must be a JSON object of named profiles');
    if (!Object.hasOwn(profiles, name)) {
        throw new Error(`Unknown worker profile "${name}". Available profiles: ${Object.keys(profiles).join(', ')}`);
    }

    const profile = profiles[name];
    if (!isObject(profile)) throw new Error(`Worker profile "${name}" must be an object`);
    const {execute = [], script = 0, ...others} = profile;
    const [unknown] = Object.keys(others);
    if (unknown !== undefined) throw new Error(`Worker profile "${name}" has an unknown setting "${unknown}". Settings: execute, script`);

    if (!Array.isArray(execute) || !execute.every(isTag) || new Set(execute).size !== execute.length) {
        throw new Error(`Worker profile "${name}" must set "execute" to a list of different tags, most important first. Tags: ${TAGS.join(', ')}`);
    }
    if (typeof script !== 'number' || !Number.isSafeInteger(script) || script < 0) {
        throw new Error(`Worker profile "${name}" must set "script" to a whole number, zero or more`);
    }
    if (execute.length === 0 && script === 0) throw new Error(`Worker profile "${name}" doesn't run any jobs. Set "execute" or "script"`);
    return {execute, script};
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTag(value: unknown): value is Tag {
    return TAGS.includes(value as Tag);
}
