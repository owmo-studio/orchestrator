import {confirm, input, number, select} from '@inquirer/prompts';
import * as dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import seedrandom from 'seedrandom';
import {parseArgs, styleText} from 'util';
import {v4 as uuidv4} from 'uuid';
import {getEnvironment} from '../common/environment';
import {getMinimumPadding, parseFrameRanges} from '../common/frameRanges';
import {doesDirectoryExist, makeHashStringUsingPRNG} from '../common/helpers';
import {findFreeFolder, getOutputRoot, listProjects, makeLabel} from '../common/outputRoot';
import {getTemporalAddress, MissingSettingError} from '../common/temporalAddress';
import type {ScriptConfig} from '../interfaces';
import {
    checkJob,
    findCommitFolderProblems,
    findFolderProblems,
    findFrameProblems,
    findPageProblems,
    findRefProblems,
    findRepoProblems,
    findSeedProblems,
    findURLProblems,
    InvalidJobError,
    readJobFile,
} from '../jobs/jobFile';
import {MAX_PADDING, MAX_SEEDS, MAX_SEQUENCES} from '../constants';
import {Orchestrator} from '../jobs/orchestrator';
import {PackingError} from '../jobs/payload';
import {listScriptSets, readScriptSet, type ScriptSet} from '../jobs/scripts';
import type {Artwork, Commit, JobDefinition, Priority, Tag} from '../jobs/types';
import {describeJob} from './describeJob';

dotenv.config({quiet: true});

const USAGE = `Usage: npm run submit                         answer questions about the job
       npm run submit -- --file job.json      submit a job file. --yes skips the confirmation

This submits to the production server. Use "npm run submit:test" for the test server.`;

async function run() {
    const {values: options} = parseArgs({
        options: {
            file: {type: 'string'},
            yes: {type: 'boolean', default: false},
            help: {type: 'boolean', default: false},
        },
    });
    if (options.help) return console.log(USAGE);

    // A file is checked before connecting, so its mistakes show up even without a server.
    const fromFile = options.file === undefined ? undefined : readJobFile(options.file);
    const environment = getEnvironment();
    const address = getTemporalAddress();
    const orchestrator = await Orchestrator.connect(address);
    try {
        const id = uuidv4();
        const definition = fromFile ?? (await askForJob(id, orchestrator));
        console.log(`\n${describeJob(definition, environment, address)}\n`);
        if (hasJob(definition.outputPath)) {
            console.log(`${styleText('yellow', 'This output folder already has a job. Files with the same name will be replaced.')}\n`);
        }
        if (!options.yes && !(await confirm({message: `Submit to ${environment}?`}))) return console.log('Nothing was submitted.');
        // Packing can take a while, and stopping it has to leave nothing behind.
        const stop = new AbortController();
        process.once('SIGINT', () => stop.abort());
        await orchestrator.submit(definition, id, {signal: stop.signal, onProgress: step => console.log(`${step}…`)});
        console.log(`\nSubmitted "${definition.name}" to ${environment} - ${id}\n`);
    } finally {
        await orchestrator.close();
    }
}

function hasJob(outputPath: string): boolean {
    return fs.existsSync(path.join(outputPath, 'job.json'));
}

async function askForJob(id: string, orchestrator: Orchestrator): Promise<JobDefinition> {
    const goal = await select({
        message: 'What do you want to do?',
        choices: [
            {name: 'explore', value: 'explore', description: 'Generate random seeds to render'},
            {name: 'render', value: 'render', description: 'Render a specific configuration'},
        ],
    });
    const type = await select({
        message: goal === 'render' ? 'What type of render?' : 'What type of exploration?',
        choices: [
            {name: 'frame(s)', value: 'frames', description: 'Render single seeded frame(s)'},
            {name: 'sequence(s)', value: 'sequences', description: 'Render sequence(s) of seeded frame(s)'},
        ],
    });

    const artwork = await askForArtwork();

    const project = await askForFolder();
    const labelText = await input({
        message: 'Label:',
        required: true,
        validate: text => /^[a-z0-9-]+$/.test(makeLabel(text)) || 'Use only letters, numbers, spaces and dashes',
    });
    const label = makeLabel(labelText);

    const perSeedDirectory =
        type === 'sequences' &&
        (await confirm({
            message: 'Render each seed to sub-directory?',
            default: true,
        }));

    let seeds: Array<string>;
    if (goal === 'render') {
        const text = await input({
            message: 'Seed(s):',
            required: true,
            default: makeSeeds(id, 1)[0],
            validate: seeds => answer(findSeedProblems(seeds.split(','))),
        });
        seeds = text.split(',');
        console.log('\n', seeds, '\n');
    } else {
        const count = await number({
            message: 'How many do you want? (1...N):',
            required: true,
            default: 1,
            min: 1,
            max: type === 'sequences' ? MAX_SEQUENCES : MAX_SEEDS,
        });
        seeds = makeSeeds(id, count);
    }

    const width = await number({
        message: 'Width (px):',
        required: true,
        default: 1000,
        min: 1,
    });

    const height = await number({
        message: 'Height (px):',
        required: true,
        default: 1000,
        min: 1,
    });

    const devicePixelRatio = await number({
        message: 'Pixel Ratio:',
        required: true,
        default: 1,
        step: 'any',
        validate: ratio => (ratio ?? 0) > 0 || 'It must be above zero',
    });

    const sequence = type === 'sequences' ? {...(await askForFrames(seeds.length)), perSeedDirectory} : undefined;

    const scripts = await askForScripts();

    const tag = await select<Tag>({
        message: 'Which workers can run it?',
        choices: [
            {name: 'general', value: 'general', description: 'Any worker that takes general work'},
            {name: 'dedicated', value: 'dedicated', description: 'Only workers that take dedicated work. It waits until one is running'},
        ],
        default: 'general',
    });

    const name = await input({
        message: 'Job name:',
        required: true,
        validate: name => name.trim() !== '' || 'Give the job a name',
        default: label,
    });

    const priority = await select<Priority>({
        message: 'Priority:',
        choices: [
            {name: 'urgent', value: 'urgent', description: 'Before every other job'},
            {name: 'high', value: 'high', description: 'Before every normal and low job'},
            {name: 'normal', value: 'normal', description: 'In the order submitted'},
            {name: 'low', value: 'low', description: 'After every other job'},
        ],
        default: 'normal',
    });

    // An open job's folder counts too, because it's only made once the job starts.
    const openFolders = new Set((await orchestrator.listJobs()).map(job => job.outputPath));
    const taken: Array<string> = [];
    const outputPath = findFreeFolder(project, label, folder => {
        const isTaken = fs.existsSync(folder) || openFolders.has(folder);
        if (isTaken) taken.push(path.basename(folder));
        return isTaken;
    });
    if (taken.length > 0) console.log(`\n${taken.at(-1)} is taken, so this job goes to ${path.basename(outputPath)}.`);

    // The same check as a file, so both give the same job.
    return checkJob({
        name,
        priority,
        tag,
        outputPath,
        seeds,
        sequence,
        width,
        height,
        renderer: {type: 'browser', ...artwork, devicePixelRatio},
        scripts,
    });
}

async function askForArtwork(): Promise<Artwork> {
    const kind = await select({
        message: 'Where is the artwork?',
        choices: [
            {name: 'URL', value: 'url', description: 'On a server that keeps running until the job is done'},
            {name: 'Git commit', value: 'commit', description: 'Built here and sent along, so nothing has to keep running'},
            {name: 'Folder', value: 'folder', description: 'Files on this machine that are ready to host. They are sent along'},
        ],
    });
    if (kind === 'url') return {url: await input({message: 'URL:', required: true, validate: url => answer(findURLProblems(url))})};
    if (kind === 'folder') {
        // Dragging a folder into the terminal adds a space after its path.
        const folder = await input({message: 'Path of the folder:', required: true, validate: folder => answer(findFolderProblems(folder.trim()))});
        return {folder: folder.trim(), page: await askForPage()};
    }
    const commit: Commit = {
        repo: await input({message: 'Git repository:', required: true, validate: repo => answer(findRepoProblems(repo))}),
        ref: await input({message: 'Tag, branch or full commit hash:', required: true, validate: ref => answer(findRefProblems(ref))}),
    };
    const build = await input({message: 'Build command, such as "npm ci && npm run build" (empty for none):'});
    if (build.trim()) commit.build = build.trim();
    const folder = await input({
        message: 'Folder to host, such as "dist" (empty for the whole repo):',
        validate: folder => answer(findCommitFolderProblems(folder.trim() || '.')),
    });
    if (folder.trim()) commit.folder = folder.trim();
    return {commit, page: await askForPage()};
}

async function askForPage(): Promise<string> {
    return input({message: 'Page, with its URL parameters:', required: true, default: '/', validate: page => answer(findPageProblems(page))});
}

// The project's folder. The job makes a folder of its own in it.
async function askForFolder(): Promise<string> {
    const outputRoot = getOutputRoot();
    const isTest = getEnvironment() === 'test';
    const known = isTest ? [{name: 'out/ in this repo', value: outputRoot!}] : findProjects(outputRoot);
    const choice = await select({
        message: isTest ? 'Where should it go?' : 'Project:',
        pageSize: 15,
        choices: [...known, {name: 'Another folder', value: '', description: 'Type its full path'}],
    });
    if (choice) return choice;
    const folder = await input({
        message: 'Path of the folder:',
        required: true,
        // Dragging a folder into the terminal adds a space after its path.
        validate: folder => doesDirectoryExist(folder.trim()) || "This folder doesn't exist",
    });
    return path.resolve(folder.trim());
}

function findProjects(outputRoot: string | undefined): Array<{name: string; value: string}> {
    if (!outputRoot) return [];
    try {
        return listProjects(outputRoot).map(name => ({name, value: path.resolve(outputRoot, name)}));
    } catch (err) {
        console.log(styleText('yellow', `Could not read the projects in OUTPUT_ROOT_PATH: ${(err as Error).message}`));
        return [];
    }
}

async function askForFrames(sequenceCount: number) {
    const frames = await input({
        message: 'Frame range(s):',
        required: true,
        default: '0',
        validate: frames => answer(findFrameProblems(frames, sequenceCount)),
    });

    const minimumPadding = getMinimumPadding(parseFrameRanges(frames));
    const padding = await number({
        message: 'Frame padding:',
        required: true,
        default: minimumPadding,
        min: minimumPadding,
        max: MAX_PADDING,
    });

    const fps = await number({
        message: 'Framerate (FPS):',
        required: true,
        default: 30,
        min: 1,
        step: 'any',
    });
    return {frames, fps, padding};
}

async function askForScripts(): Promise<ScriptConfig | undefined> {
    const sets = findScriptSets();
    const choice = await select<ScriptSet | 'none' | 'file'>({
        message: 'Which scripts should run?',
        pageSize: 15,
        choices: [
            {name: 'None', value: 'none'},
            ...sets.map(set => ({
                name: set.name,
                value: set,
                description: set.description,
                disabled: set.problems.length > 0 && `can't be used: ${set.problems[0]}`,
            })),
            {name: 'Another file', value: 'file', description: 'A JSON file with pre and post scripts'},
        ],
        default: 'none',
    });
    if (choice === 'none') return undefined;
    if (choice !== 'file') return choice.scripts;
    const filePath = await input({
        message: 'Path of the file:',
        required: true,
        validate: filePath => answer(readScriptSet(filePath).problems),
    });
    return readScriptSet(filePath).scripts;
}

function findScriptSets(): Array<ScriptSet> {
    const scriptsPath = process.env.SCRIPTS_PATH;
    if (!scriptsPath) return [];
    try {
        return listScriptSets(scriptsPath);
    } catch (err) {
        console.log(styleText('yellow', `Could not read the sets in SCRIPTS_PATH: ${(err as Error).message}`));
        return [];
    }
}

// What a question shows: nothing wrong, or what to fix.
function answer(problems: Array<string>): true | string {
    return problems.length === 0 || problems.join('\n');
}

// The same job ID always gives the same seeds.
function makeSeeds(jobId: string, count: number): Array<string> {
    const prng = seedrandom(jobId);
    return Array.from({length: count}, () => makeHashStringUsingPRNG(prng));
}

run().catch(err => {
    // Ctrl+C is a choice, not an error.
    if (err instanceof Error && ['ExitPromptError', 'AbortError'].includes(err.name)) {
        console.log('\nNothing was submitted.');
        process.exitCode = 130;
        return;
    }
    console.error(err instanceof InvalidJobError || err instanceof MissingSettingError || err instanceof PackingError ? err.message : err);
    process.exitCode = 1;
});
