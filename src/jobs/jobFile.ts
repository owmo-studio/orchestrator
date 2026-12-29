import fs from 'fs';
import path from 'path';
import {randomBytes} from 'crypto';
import {countFrames, getMinimumPadding, parseFrameRanges} from '../common/frameRanges';
import {composeEngineConfigURL, isPlainObject, isValidURL} from '../common/helpers';
import {MAX_FRAMES, MAX_PADDING, MAX_RENDER_DURATION_MS, MAX_SEED_LENGTH, MAX_SEEDS, MAX_SEQUENCES} from '../constants';
import {packScripts, readScripts} from './scripts';
import {isWholeNumber, Settings} from './settings';
import {JOB_FILE_FORMAT, PRIORITIES, TAGS, type Artwork, type Commit, type JobDefinition} from './types';

const SEED_PATTERN = /^\w+$/;
// Stands in for a worker's own server, to check the page.
const LOCAL_SERVER = 'http://localhost';
// Such as https://github.com/owner/repo, git@github.com:owner/repo or /Users/me/repo.
const REPO_PATTERN = /^((https?|ssh|git|file):\/\/|[\w.][\w.-]*@[\w.-]+:|\/)\S/;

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
    return checkJobFile(data, path.dirname(path.resolve(filePath)));
}

// Paths of scripts can start from `folder`.
export function checkJobFile(data: unknown, folder?: string): JobDefinition {
    if (!isPlainObject(data)) throw new InvalidJobError(['A job file must be a JSON object']);
    const {format, randomSeeds, ...settings} = data;
    // From the job that saved the file. The new one gets its own.
    delete settings.id;
    delete settings.submittedAt;
    const job = format === 1 ? convertFormat1(settings) : settings;
    // Its other settings could mean something else.
    if (typeof format === 'number' && format > JOB_FILE_FORMAT) throw new InvalidJobError([`format ${format} is newer than this Orchestrator understands`]);
    const problems = format === JOB_FILE_FORMAT || format === 1 ? [] : [`"format" must be ${JOB_FILE_FORMAT}`];
    if (randomSeeds === undefined) return checkJob(job, folder, problems);
    if (job.seeds !== undefined) return checkJob(job, folder, [...problems, 'Use "seeds" or "randomSeeds", not both']);
    const isCount = isWholeNumber(randomSeeds, 1) && randomSeeds <= MAX_SEEDS;
    const seeds = Array.from({length: isCount ? randomSeeds : 1}, () => randomBytes(32).toString('hex'));
    if (!isCount) problems.push(`"randomSeeds" must be a whole number from 1 to ${MAX_SEEDS}`);
    return checkJob({...job, seeds}, folder, problems);
}

// Format 1 had capture types, which are tags now.
function convertFormat1({captureType, ...job}: Record<string, unknown>): Record<string, unknown> {
    if (captureType === undefined) return job;
    return {...job, tag: captureType === 'capture' ? 'general' : captureType === 'captureHeavy' ? 'dedicated' : captureType};
}

// Checks a job from anywhere, such as a file, the prompts or a UI, and fills in what it leaves out. That includes the
// text of its scripts, so only the machine that submits the job needs their files.
export function checkJob(data: unknown, folder?: string, knownProblems: Array<string> = []): JobDefinition {
    const problems = [...knownProblems];
    const definition = readJob(data, problems, folder);
    problems.push(...findOutputProblems(definition.outputPath));
    if (definition.scripts) definition.scripts = packScripts(definition.scripts, problems);
    if (problems.length > 0) throw new InvalidJobError(problems);
    return definition;
}

// Always returns a definition, with stand-ins for the settings it reports as problems.
function readJob(data: unknown, problems: Array<string>, folder: string | undefined): JobDefinition {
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
        ...readArtwork(rendererSettings, folder),
        devicePixelRatio: rendererSettings.number('devicePixelRatio', 1),
    };
    rendererSettings.rejectOthers();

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

    const scripts = job.has('scripts') ? readScripts(job.group('scripts'), folder) : undefined;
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

function readArtwork(settings: Settings, baseFolder: string | undefined): Artwork {
    const {problems} = settings;
    const kinds = (['url', 'commit', 'folder'] as const).filter(kind => settings.has(kind));
    if (kinds.length > 1) problems.push(`"renderer" can have only one of ${kinds.map(kind => `"${kind}"`).join(' and ')}`);
    if (kinds.length === 0) problems.push('"renderer" needs a "url", a "commit" or a "folder"');
    if (kinds.includes('url') || kinds.length === 0) {
        if (settings.has('page')) problems.push('"renderer.page" goes with a "commit" or a "folder". A "url" has its page already');
        const url = kinds.length === 0 ? '' : settings.text('url');
        if (url) problems.push(...findURLProblems(url));
        return {url};
    }

    const page = settings.has('page') ? settings.text('page') : '/';
    if (page) problems.push(...findPageProblems(page));
    if (kinds[0] === 'folder') {
        const folder = resolveFrom(baseFolder, settings.text('folder'));
        if (folder) problems.push(...findFolderProblems(folder));
        return {folder, page};
    }
    const group = settings.group('commit');
    const commit: Commit = {repo: group.text('repo'), ref: group.text('ref')};
    // Addresses have a ":" too, so only a path that starts with a dot is one from the job file's folder.
    if (/^\.{1,2}(\/|$)/.test(commit.repo)) commit.repo = resolveFrom(baseFolder, commit.repo);
    if (group.has('build')) commit.build = group.text('build');
    if (group.has('folder')) commit.folder = group.text('folder');
    group.rejectOthers();
    if (commit.repo) problems.push(...findRepoProblems(commit.repo));
    if (commit.ref) problems.push(...findRefProblems(commit.ref));
    if (commit.folder) problems.push(...findCommitFolderProblems(commit.folder));
    return {commit, page};
}

const resolveFrom = (baseFolder: string | undefined, target: string) => (baseFolder && target ? path.resolve(baseFolder, target) : target);

// Checks the folders on the machine that submits the job.
function findOutputProblems(outputPath: string): Array<string> {
    const problems: Array<string> = [];
    if (path.isAbsolute(outputPath)) {
        const output = look(outputPath);
        const parent = path.dirname(outputPath);
        if (output.error) problems.push(`"outputPath" can't be read: ${output.error}`);
        else if (output.stats && !output.stats.isDirectory()) problems.push(`"outputPath" is a file: ${outputPath}`);
        else if (!output.stats && !look(parent).stats?.isDirectory()) problems.push(`"outputPath" is in a folder that doesn't exist: ${parent}`);
    }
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

export function findPageProblems(page: string): Array<string> {
    // The second part refuses a page such as "//example.com", which is on another server.
    if (!page.startsWith('/') || !URL.canParse(page, LOCAL_SERVER) || new URL(page, LOCAL_SERVER).origin !== LOCAL_SERVER)
        return ['"renderer.page" must start with one /, such as "/" or "/index.html?samples=8"'];
    try {
        composeEngineConfigURL(new URL(page, LOCAL_SERVER).href, {});
        return [];
    } catch {
        return ['"renderer.page" has a "config" value that is not valid JSON'];
    }
}

export function findFolderProblems(folder: string): Array<string> {
    if (!path.isAbsolute(folder)) return ['"renderer.folder" must be a full path that starts with /'];
    const {stats, error} = look(folder);
    if (error) return [`"renderer.folder" can't be read: ${error}`];
    return stats?.isDirectory() ? [] : [`"renderer.folder" doesn't exist, or isn't a folder: ${folder}`];
}

export function findRepoProblems(repo: string): Array<string> {
    if (!REPO_PATTERN.test(repo)) return ['"renderer.commit.repo" must be the address of a Git repository, or its full path on this machine'];
    // The job is saved as text next to its frames.
    if (/^https?:/.test(repo) && URL.canParse(repo) && (new URL(repo).username || new URL(repo).password))
        return ['"renderer.commit.repo" can\'t have a user name or password in it, because the job file would show them'];
    return [];
}

export function findRefProblems(ref: string): Array<string> {
    return /^[^\s:~^?*[\\-][^\s:~^?*[\\]*$/.test(ref) ? [] : ['"renderer.commit.ref" must be a tag, a branch or a full commit hash'];
}

export function findCommitFolderProblems(folder: string): Array<string> {
    const isInside = !path.isAbsolute(folder) && path.normalize(folder).split(path.sep)[0] !== '..';
    return isInside ? [] : ['"renderer.commit.folder" must be a folder in the repo, such as "dist"'];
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
