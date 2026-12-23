import fs from 'fs';
import path from 'path';
import {randomBytes} from 'crypto';
import {countFrames, getMinimumPadding, parseFrameRanges} from '../common/frameRanges';
import {composeEngineConfigURL, isPlainObject, isValidURL} from '../common/helpers';
import {MAX_FRAMES, MAX_PADDING, MAX_RENDER_DURATION_MS, MAX_SEED_LENGTH, MAX_SEEDS, MAX_SEQUENCES} from '../constants';
import type {Script, ScriptConfig} from '../interfaces';
import {JOB_FILE_FORMAT, PRIORITIES, TAGS, type JobDefinition} from './types';

const SEED_PATTERN = /^\w+$/;

// Lists everything that is wrong with a job, so it can be fixed in one go.
export class InvalidJobError extends Error {
    override name = 'InvalidJobError';
    constructor(readonly problems: Array<string>) {
        super(`This job can't be submitted:\n${problems.map(problem => `  - ${problem}`).join('\n')}`);
    }
}

// Reads a job file and checks everything in it.
export function readJobFile(filePath: string): JobDefinition {
    let text: string;
    try {
        text = fs.readFileSync(filePath, 'utf-8');
    } catch (err) {
        throw new InvalidJobError([`Could not read ${filePath}: ${(err as Error).message}`]);
    }
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch (err) {
        throw new InvalidJobError([`${filePath} is not valid JSON: ${(err as Error).message}`]);
    }
    return checkJobFile(data);
}

export function checkJobFile(data: unknown): JobDefinition {
    if (!isPlainObject(data)) throw new InvalidJobError(['A job file must be a JSON object']);
    const {format, randomSeeds, ...settings} = data;
    const job = format === 1 ? convertFormat1(settings) : settings;
    // Its other settings could mean something else.
    if (typeof format === 'number' && format > JOB_FILE_FORMAT) throw new InvalidJobError([`format ${format} is newer than this Orchestrator understands`]);
    const problems = format === JOB_FILE_FORMAT || format === 1 ? [] : [`"format" must be ${JOB_FILE_FORMAT}`];
    if (randomSeeds === undefined) return checkJob(job, problems);
    if (job.seeds !== undefined) return checkJob(job, [...problems, 'Use "seeds" or "randomSeeds", not both']);
    const isCount = isWholeNumber(randomSeeds, 1) && randomSeeds <= MAX_SEEDS;
    const seeds = Array.from({length: isCount ? randomSeeds : 1}, () => randomBytes(32).toString('hex'));
    if (!isCount) problems.push(`"randomSeeds" must be a whole number from 1 to ${MAX_SEEDS}`);
    return checkJob({...job, seeds}, problems);
}

// Format 1 had capture types, which are tags now.
function convertFormat1({captureType, ...job}: Record<string, unknown>): Record<string, unknown> {
    if (captureType === undefined) return job;
    return {...job, tag: captureType === 'capture' ? 'general' : captureType === 'captureHeavy' ? 'dedicated' : captureType};
}

// Checks a job from anywhere, such as a file, the prompts or a UI, and fills in what it leaves out.
export function checkJob(data: unknown, knownProblems: Array<string> = []): JobDefinition {
    const problems = [...knownProblems];
    const definition = readJob(data, problems);
    problems.push(...findPathProblems(definition));
    if (problems.length > 0) throw new InvalidJobError(problems);
    return definition;
}

// Always returns a definition, with stand-ins for the settings it reports as problems.
function readJob(data: unknown, problems: Array<string>): JobDefinition {
    const job = new Settings(data, '', problems);

    const name = job.text('name');
    const priority = job.choice('priority', PRIORITIES, 'normal');
    const tag = job.choice('tag', TAGS, 'general');
    const outputPath = job.text('outputPath').replace(/(?<=.)\/+$/, '');
    if (outputPath && !path.isAbsolute(outputPath)) problems.push('"outputPath" must be a full path that starts with /');
    const seeds = job.list('seeds') as Array<string>;
    const width = job.whole('width', 1);
    const height = job.whole('height', 1);
    const frameTimeLimitMinutes = job.has('frameTimeLimitMinutes') ? job.number('frameTimeLimitMinutes') : undefined;
    const longestTimeLimit = MAX_RENDER_DURATION_MS / 60_000;
    if ((frameTimeLimitMinutes ?? 0) > longestTimeLimit) problems.push(`"frameTimeLimitMinutes" can be up to ${longestTimeLimit}`);

    const rendererSettings = job.group('renderer');
    const renderer = {
        type: rendererSettings.choice('type', ['browser'] as const),
        url: rendererSettings.text('url'),
        devicePixelRatio: rendererSettings.number('devicePixelRatio', 1),
    };
    rendererSettings.rejectOthers();
    if (renderer.url) problems.push(...findURLProblems(renderer.url));

    if (job.isList('seeds')) problems.push(...findSeedProblems(seeds));

    let sequence: JobDefinition['sequence'];
    if (job.has('sequence')) {
        const settings = job.group('sequence');
        const frames = settings.text('frames');
        const frameProblems = frames ? findFrameProblems(frames, seeds.length) : [];
        problems.push(...frameProblems);
        // File names sort in frame order only if every number has as many digits as the highest.
        const minimumPadding = frames && frameProblems.length === 0 ? getMinimumPadding(parseFrameRanges(frames)) : 1;
        sequence = {
            frames,
            fps: settings.number('fps'),
            padding: settings.whole('padding', minimumPadding, minimumPadding, MAX_PADDING),
            perSeedDirectory: settings.flag('perSeedDirectory', true),
        };
        settings.rejectOthers();
    }

    const scripts = job.has('scripts') ? readScripts(job.group('scripts')) : undefined;
    job.rejectOthers();
    return {
        name,
        priority,
        tag,
        outputPath,
        seeds,
        ...(sequence && {sequence}),
        width,
        height,
        ...(frameTimeLimitMinutes !== undefined && {frameTimeLimitMinutes}),
        renderer,
        ...(scripts && {scripts}),
    };
}

// Checks the folders and scripts on the machine that submits the job.
function findPathProblems({outputPath, scripts}: JobDefinition): Array<string> {
    const problems: Array<string> = [];
    if (path.isAbsolute(outputPath)) {
        const output = look(outputPath);
        const parent = path.dirname(outputPath);
        if (output.error) problems.push(`"outputPath" can't be read: ${output.error}`);
        else if (output.stats && !output.stats.isDirectory()) problems.push(`"outputPath" is a file: ${outputPath}`);
        else if (!output.stats && !look(parent).stats?.isDirectory()) problems.push(`"outputPath" is in a folder that doesn't exist: ${parent}`);
    }
    problems.push(...findMissingScripts(scripts));
    return problems;
}

// Neither means that nothing is there.
function look(target: string): {stats?: fs.Stats; error?: string} {
    try {
        return {stats: fs.statSync(target, {throwIfNoEntry: false})};
    } catch (err) {
        return {error: (err as Error).message};
    }
}

function listScripts(scripts: ScriptConfig | undefined): Array<Script> {
    return Object.values(scripts ?? {}).flatMap(event => [...(event?.pre ?? []), ...(event?.post ?? [])]);
}

// The checks below are also used while someone answers the questions of `npm run submit`.

export function findURLProblems(url: string): Array<string> {
    if (!isValidURL(url) || !URL.canParse(url)) return ['"renderer.url" must be a web address that starts with http:// or https://'];
    try {
        // Artwork settings can be part of the address, and every frame would fail if they can't be read.
        composeEngineConfigURL(url, {});
        return [];
    } catch {
        return ['"renderer.url" has a "config" value that is not valid JSON'];
    }
}

export function findSeedProblems(seeds: Array<unknown>): Array<string> {
    if (seeds.length === 0) return ['"seeds" must have at least one seed'];
    const problems: Array<string> = [];
    const texts = seeds.filter(seed => typeof seed === 'string');
    const notText = seeds.find(seed => typeof seed !== 'string');
    if (texts.length < seeds.length) problems.push(`Seeds must be texts in quotes, unlike ${JSON.stringify(notText)}`);
    const wrong = texts.find(seed => !SEED_PATTERN.test(seed));
    if (wrong !== undefined) problems.push(`Seeds can have only letters, numbers and _, unlike ${JSON.stringify(wrong)}`);
    if (texts.some(seed => seed.length > MAX_SEED_LENGTH)) problems.push(`A seed can have up to ${MAX_SEED_LENGTH} characters`);
    // Macs don't tell capital letters apart in file names.
    if (new Set(seeds.map(seed => String(seed).toLowerCase())).size !== seeds.length)
        problems.push('Each seed can be used only once in a job, because its files would overwrite each other');
    if (seeds.length > MAX_SEEDS) problems.push(`A job can have up to ${MAX_SEEDS} seeds, not ${seeds.length}`);
    return problems;
}

export function findFrameProblems(frames: string, sequenceCount: number): Array<string> {
    try {
        const count = countFrames(parseFrameRanges(frames)) * sequenceCount;
        const problems: Array<string> = [];
        if (sequenceCount > MAX_SEQUENCES) problems.push(`A job can have up to ${MAX_SEQUENCES} sequences, not ${sequenceCount}`);
        if (count > MAX_FRAMES) problems.push(`A job can have up to ${MAX_FRAMES} frames, not ${count}`);
        return problems;
    } catch (err) {
        return [`"sequence.frames": ${(err as Error).message}`];
    }
}

export function findScriptProblems(data: unknown): Array<string> {
    const problems: Array<string> = [];
    const scripts = readScripts(new Settings(data, 'scripts', problems));
    return [...problems, ...findMissingScripts(scripts)];
}

function findMissingScripts(scripts: ScriptConfig | undefined): Array<string> {
    const paths = new Set(listScripts(scripts).map(script => script.path));
    return [...paths]
        .filter(script => path.isAbsolute(script))
        .flatMap(script => {
            const {stats, error} = look(script);
            if (error) return [`This script can't be read: ${error}`];
            return stats?.isFile() ? [] : [`This script doesn't exist: ${script}`];
        });
}

function readScripts(settings: Settings): ScriptConfig {
    const scripts: ScriptConfig = {};
    for (const event of ['work', 'sequence', 'frame'] as const) {
        if (!settings.has(event)) continue;
        const phases = settings.group(event);
        scripts[event] = {};
        for (const when of ['pre', 'post'] as const) {
            if (phases.has(when))
                scripts[event][when] = phases.list(when).map((script, i) => readScript(script, `${phases.name}.${when}[${i}]`, settings.problems));
        }
        phases.rejectOthers();
    }
    settings.rejectOthers();
    return scripts;
}

function readScript(data: unknown, name: string, problems: Array<string>): Script {
    const settings = new Settings(data, name, problems);
    const script: Script = {path: settings.text('path')};
    if (script.path && (!path.isAbsolute(script.path) || path.extname(script.path) !== '.sh'))
        problems.push(`"${name}.path" must be the full path of a .sh file`);
    if (settings.has('args')) {
        script.args = settings.list('args') as Array<string>;
        if (script.args.some(arg => typeof arg !== 'string')) problems.push(`"${name}.args" must be a list of texts, such as ["mp4", "20"]`);
    }
    settings.rejectOthers();
    return script;
}

function isWholeNumber(value: unknown, minimum: number): value is number {
    return Number.isSafeInteger(value) && (value as number) >= minimum;
}

// Reads one group of settings, and collects problems instead of stopping at the first.
class Settings {
    readonly #values: Record<string, unknown>;
    readonly #known = new Set<string>();

    readonly problems: Array<string>;

    constructor(
        data: unknown,
        readonly name: string,
        problems: Array<string>,
    ) {
        this.#values = isPlainObject(data) ? data : {};
        // Reported once, instead of again for each setting inside it.
        this.problems = isPlainObject(data) ? problems : [];
        if (!isPlainObject(data))
            problems.push(name ? `"${name}" ${data === undefined ? 'is missing' : 'must be a group of settings in { }'}` : 'A job must be a JSON object');
    }

    isList(key: string): boolean {
        return Array.isArray(this.#values[key]);
    }

    has(key: string): boolean {
        this.#known.add(key);
        return this.#values[key] !== undefined;
    }

    text(key: string): string {
        return this.#read(key, value => typeof value === 'string' && value.trim() !== '', 'must be a text') ?? '';
    }

    number(key: string, fallback?: number): number {
        return this.#read(key, value => Number.isFinite(value) && (value as number) > 0, 'must be a number above zero', fallback) ?? 1;
    }

    whole(key: string, minimum: number, fallback?: number, maximum = Infinity): number {
        const rule = `must be a whole number, ${maximum === Infinity ? `${minimum} or more` : `from ${minimum} to ${maximum}`}`;
        return this.#read(key, value => isWholeNumber(value, minimum) && value <= maximum, rule, fallback) ?? minimum;
    }

    flag(key: string, fallback: boolean): boolean {
        return this.#read(key, value => typeof value === 'boolean', 'must be true or false', fallback) ?? fallback;
    }

    list(key: string): Array<unknown> {
        return this.#read(key, value => Array.isArray(value), 'must be a list in [ ]') ?? [];
    }

    choice<T extends string>(key: string, options: ReadonlyArray<T>, fallback?: T): T {
        return this.#read(key, value => options.includes(value as T), `must be ${options.map(option => `"${option}"`).join(' or ')}`, fallback) ?? options[0];
    }

    group(key: string): Settings {
        this.#known.add(key);
        return new Settings(this.#values[key], this.name ? `${this.name}.${key}` : key, this.problems);
    }

    rejectOthers(): void {
        for (const key of Object.keys(this.#values).filter(key => !this.#known.has(key))) {
            const reason = /pool|run|attempt|retr/i.test(key) ? '. The pool size and the waits after a failure are the same for every job' : '';
            this.problems.push(`"${this.name ? `${this.name}.` : ''}${key}" is not a job setting${reason}`);
        }
    }

    #read<T>(key: string, isValid: (value: unknown) => boolean, rule: string, fallback?: T): T | undefined {
        this.#known.add(key);
        const value = this.#values[key];
        if (value === undefined && fallback !== undefined) return fallback;
        if (isValid(value)) return value as T;
        this.problems.push(`"${this.name ? `${this.name}.` : ''}${key}" ${value === undefined ? 'is missing' : rule}`);
        return undefined;
    }
}
