import {confirm, input, number, select} from '@inquirer/prompts';
import * as dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import seedrandom from 'seedrandom';
import {parseArgs} from 'util';
import {v4 as uuidv4} from 'uuid';
import {getMinimumPadding, parseFrameRanges} from '../common/frameRanges';
import {doesDirectoryExist, getDirectoryDateString, makeHashStringUsingPRNG} from '../common/helpers';
import {getTemporalAddress} from '../common/temporalAddress';
import type {CaptureType, ScriptConfig} from '../interfaces';
import {checkJob, findFrameProblems, findScriptProblems, findSeedProblems, findURLProblems, InvalidJobError, readJobFile} from '../jobs/jobFile';
import {MAX_PADDING, MAX_SEEDS, MAX_SEQUENCES} from '../constants';
import {Orchestrator} from '../jobs/orchestrator';
import {JobPlan} from '../jobs/plan';
import type {JobDefinition, Priority} from '../jobs/types';

dotenv.config({quiet: true});

const USAGE = `Usage: npm run submit                         answer questions about the job
       npm run submit -- --file job.json      submit a job file. --yes skips the confirmation`;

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
    const address = getTemporalAddress();
    const orchestrator = await Orchestrator.connect(address);
    try {
        const id = uuidv4();
        const definition = fromFile ?? (await askForJob(id));
        console.log(`\n${describe(definition)}\n`);
        if (!options.yes && !(await confirm({message: `Submit to ${address}?`}))) return console.log('Nothing was submitted.');
        await orchestrator.submit(definition, id);
        console.log(`\nSubmitted "${definition.name}" - ${id}\n`);
    } finally {
        await orchestrator.close();
    }
}

function describe(definition: JobDefinition): string {
    const {name, priority, captureType, seeds, sequence, width, height, renderer, outputPath} = definition;
    const {total} = new JobPlan(definition).countFrames();
    const work = sequence ? `${seeds.length} sequence(s) of frames ${sequence.frames}, ${total} in total` : `${total} still frame(s)`;
    return [
        `${name} (${priority} priority, ${captureType === 'captureHeavy' ? 'heavy' : 'ordinary'} captures)`,
        `  ${work}, ${width} × ${height} px`,
        `  From ${renderer.url}`,
        `  To ${outputPath}`,
        ...(fs.existsSync(path.join(outputPath, 'job.json')) ? ['  This folder already has a job. Files with the same name will be replaced.'] : []),
    ].join('\n');
}

async function askForJob(id: string): Promise<JobDefinition> {
    const isProduction = process.env.NODE_ENV === 'production';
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

    const url = await input({
        message: 'URL:',
        required: true,
        validate: url => answer(findURLProblems(url)),
    });

    const outputRootPath = await input({
        message: 'Output root directory path:',
        default: isProduction ? (process.env.OUTPUT_ROOT_PATH ?? path.dirname(__dirname)) : `${path.join(path.dirname(__dirname), '..', 'out')}`,
        validate: path => doesDirectoryExist(path),
    });

    const useSubDirectory = await confirm({
        message: 'Render to dated sub-directory?',
        default: true,
    });

    let label = '';
    let outputPath = path.resolve(outputRootPath);
    if (useSubDirectory) {
        label = await input({
            message: 'Label for sub-directory (optional):',
            default: '',
            required: false,
            validate: label => label === '' || /^[a-zA-Z0-9-]+$/.test(label),
        });
        outputPath = path.join(outputPath, [getDirectoryDateString(), label, id].filter(Boolean).join('__'));
    }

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

    const configPath = await input({
        message: 'Pre/Post JSON config (optional):',
        default: '',
        validate: configPath => answer(readScriptConfig(configPath).problems),
    });
    const {scripts} = readScriptConfig(configPath);

    const captureType = await select<CaptureType>({
        message: 'Where should captures run?',
        choices: [
            {name: 'ordinary', value: 'capture', description: 'Any worker whose profile allows "capture"'},
            {
                name: 'heavy',
                value: 'captureHeavy',
                description: 'Only workers whose profile allows "captureHeavy". Captures wait until one is running',
            },
        ],
        default: 'capture',
    });

    const name = await input({
        message: 'Job name:',
        required: true,
        validate: name => name.trim() !== '' || 'Give the job a name',
        default: label || getDirectoryDateString(),
    });

    const priority = await select<Priority>({
        message: 'Priority:',
        choices: [
            {name: 'high', value: 'high', description: 'Before every normal and low job'},
            {name: 'normal', value: 'normal', description: 'In the order submitted'},
            {name: 'low', value: 'low', description: 'After every other job'},
        ],
        default: 'normal',
    });

    // The same check as a file, so both give the same job.
    return checkJob({
        name,
        priority,
        captureType,
        outputPath,
        seeds,
        sequence,
        width,
        height,
        renderer: {type: 'browser', url, devicePixelRatio},
        scripts,
    });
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

function readScriptConfig(configPath: string): {scripts?: ScriptConfig; problems: Array<string>} {
    if (configPath === '') return {problems: []};
    try {
        const scripts = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        return {scripts, problems: findScriptProblems(scripts)};
    } catch (err) {
        return {problems: [`Could not read this file: ${(err as Error).message}`]};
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
    // Ctrl+C at a prompt is a choice, not an error.
    if (err instanceof Error && err.name === 'ExitPromptError') {
        console.log('\nNothing was submitted.');
        process.exitCode = 130;
        return;
    }
    console.error(err instanceof InvalidJobError ? err.message : err);
    process.exitCode = 1;
});
