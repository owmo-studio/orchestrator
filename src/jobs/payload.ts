import fs from 'fs';
import os from 'os';
import path from 'path';
import {pipeline} from 'stream/promises';
import JSZip from 'jszip';
import {runCommand} from '../common/command';
import {callDrive} from '../common/drives';
import {getHostedFile} from '../common/hostedFiles';
import {getPayloadPath} from '../common/payloads';
import {MAX_PAYLOAD_SIZE} from '../constants';
import type {Commit, JobDefinition} from './types';

const FULL_HASH = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
// Long enough for a large payload on a slow network drive.
const COPY_TIMEOUT_MS = 10 * 60 * 1000;

export interface PackOptions {
    // Called with each step as it starts, such as "Building it".
    onProgress?: (step: string) => void;
    signal?: AbortSignal;
}

// The files of a job couldn't be packed, for a reason that the person who submits it can do something about.
export class PackingError extends Error {
    override name = 'PackingError';
}

// Puts the files of a job that brings its own next to its output folder, for its workers to host. Returns the job with the
// exact commit in it. A job with a URL has nothing to pack.
export async function packPayload(definition: JobDefinition, jobId: string, options: PackOptions = {}): Promise<JobDefinition> {
    const {renderer, outputPath} = definition;
    if ('url' in renderer) return definition;
    const {onProgress = () => {}, signal} = options;
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-submit-')));
    try {
        let folder: string;
        let packed = definition;
        if ('commit' in renderer) {
            const commit = await checkOut(renderer.commit, path.join(directory, 'repo'), options);
            folder = path.join(directory, 'repo', commit.folder ?? '');
            packed = {...definition, renderer: {...renderer, commit}};
        } else {
            folder = renderer.folder;
        }
        const files = listFiles(folder);
        checkPage(renderer.page, new Set(files.map(({name}) => name)));
        onProgress(`Packing ${files.length === 1 ? '1 file' : `${files.length} files`}`);
        const zip = path.join(directory, 'payload.zip');
        await writeZip(files, zip);
        signal?.throwIfAborted();
        onProgress(`Copying ${formatSize(fs.statSync(zip).size)} to ${path.dirname(getPayloadPath(outputPath, jobId))}`);
        await copyPayload(zip, getPayloadPath(outputPath, jobId));
        return packed;
    } finally {
        fs.rmSync(directory, {recursive: true, force: true});
    }
}

export async function removePayloadFile(definition: JobDefinition, jobId: string): Promise<void> {
    if ('url' in definition.renderer) return;
    await callDrive(() => fs.promises.rm(getPayloadPath(definition.outputPath, jobId), {force: true}));
}

// Gets only this commit, and builds it.
async function checkOut(commit: Commit, directory: string, {onProgress = () => {}, signal}: PackOptions): Promise<Commit> {
    const {repo, ref, build, folder} = commit;
    // Without a terminal to ask in, Git would wait for a password forever.
    const gitEnvironment = {...process.env, GIT_TERMINAL_PROMPT: '0'};
    const git = (...args: Array<string>) => runCommand('git', args, {cwd: directory, env: gitEnvironment, signal});
    fs.mkdirSync(directory);

    onProgress(`Getting ${ref} from ${repo}`);
    await explain('Git is needed to submit a commit', () => git('init', '--quiet'));
    const hint = /^[0-9a-f]{7,39}$/.test(ref) ? '. A commit needs its full hash, with 40 characters' : '';
    await explain(`Could not get ${ref} from ${repo}${hint}`, () => git('fetch', '--quiet', '--depth', '1', '--', repo, ref));
    await explain(`Could not check out ${ref}`, () => git('checkout', '--quiet', '--detach', 'FETCH_HEAD'));
    const hash = await git('rev-parse', 'HEAD');
    if (FULL_HASH.test(ref) && hash !== ref) throw new PackingError(`${repo} answered with commit ${hash} instead of ${ref}`);

    if (build) {
        onProgress(`Building ${hash.slice(0, 7)} with "${build}"`);
        await explain(`The build of ${ref} failed`, () => runCommand('bash', ['-e', '-c', build], {cwd: directory, env: getBuildEnvironment(), signal}));
    }
    const target = path.join(directory, folder ?? '');
    if (!fs.statSync(target, {throwIfNoEntry: false})?.isDirectory())
        throw new PackingError(`${ref} has no folder "${folder}"${build ? ' after its build' : '. If a build makes it, add the command as "build"'}`);
    return {...commit, ref: hash};
}

// In production, npm leaves out the tools that most projects build with. And what npm sets for this Orchestrator, such as
// silence from `npm run -s`, isn't meant for the npm of the build.
function getBuildEnvironment(): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_ENV' && !name.startsWith('npm_')));
}

async function explain<T>(what: string, work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        throw new PackingError(`${what}. ${err instanceof Error ? err.message : String(err)}`, {cause: err});
    }
}

interface PackedFile {
    // Its path from the hosted folder.
    name: string;
    path: string;
}

// Everything except hidden files, such as .git and .env. Links are followed, so what they lead to is packed too.
function listFiles(root: string): Array<PackedFile> {
    const files: Array<PackedFile> = [];
    let size = 0;
    function visit(folder: string, prefix: string, parents: Array<string>) {
        const real = fs.realpathSync(folder);
        // A link to a folder that it's in would never end.
        if (parents.includes(real)) return;
        for (const name of fs.readdirSync(folder).sort()) {
            if (name.startsWith('.')) continue;
            const target = path.join(folder, name);
            const stats = fs.statSync(target, {throwIfNoEntry: false});
            if (stats?.isDirectory()) visit(target, `${prefix}${name}/`, [...parents, real]);
            if (!stats?.isFile()) continue;
            files.push({name: prefix + name, path: target});
            size += stats.size;
            if (size > MAX_PAYLOAD_SIZE)
                throw new PackingError(`The files to host can be up to ${formatSize(MAX_PAYLOAD_SIZE)} together. Host only the folder that the page needs`);
        }
    }
    visit(root, '', []);
    return files;
}

// Otherwise every frame would fail, over and over.
function checkPage(page: string, names: Set<string>): void {
    const file = getHostedFile(new URL(page, 'http://localhost').pathname);
    if (file !== undefined && names.has(file)) return;
    throw new PackingError(`The page ${page} isn't in the files to host, because there is no ${file ?? 'such file'}`);
}

async function writeZip(files: Array<PackedFile>, target: string): Promise<void> {
    const zip = new JSZip();
    for (const file of files) zip.file(file.name, await fs.promises.readFile(file.path), {createFolders: false});
    await pipeline(zip.generateNodeStream({streamFiles: true, compression: 'DEFLATE'}), fs.createWriteStream(target));
}

// It only gets its name once the whole copy is there.
async function copyPayload(source: string, target: string): Promise<void> {
    const partial = `${target}.partial`;
    await callDrive(() => fs.promises.mkdir(path.dirname(target), {recursive: true}));
    try {
        await callDrive(() => fs.promises.copyFile(source, partial), COPY_TIMEOUT_MS);
        await callDrive(() => fs.promises.rename(partial, target));
    } catch (err) {
        await callDrive(() => fs.promises.rm(partial, {force: true})).catch(() => {});
        throw new PackingError(`Could not copy the files to ${path.dirname(target)}. ${(err as Error).message}`, {cause: err});
    }
}

function formatSize(bytes: number): string {
    return bytes < 1e6 ? `${Math.ceil(bytes / 1000)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
