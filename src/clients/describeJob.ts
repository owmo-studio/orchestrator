import type {Environment} from '../common/environment';
import {capitalize, formatFields} from '../common/fields';
import type {JobType, Script} from '../interfaces';
import {JobPlan} from '../jobs/plan';
import type {JobDefinition} from '../jobs/types';

const MAX_SEEDS_SHOWN = 5;
const JOB_TYPE_NAMES: Record<JobType, string> = {capture: 'captures', captureHeavy: 'heavy captures', script: 'scripts'};

// Everything a job is about to do, to check before it's submitted.
export function describeJob(job: JobDefinition, environment: Environment, address: string): string {
    const {name, priority, captureType, seeds, sequence, width, height, renderer, frameTimeLimitMinutes, outputPath} = job;
    const scripts = describeScripts(job);
    return formatFields([
        ['Environment', `${capitalize(environment)}, ${address}`],
        ['Name', name],
        ['Priority', capitalize(priority)],
        ['Captures', captureType === 'captureHeavy' ? 'Heavy' : 'Ordinary'],
        ['URL', renderer.url],
        ['Size', `${width} × ${height} px, pixel ratio ${renderer.devicePixelRatio}`],
        ['Frames', describeFrames(job)],
        [seeds.length === 1 ? 'Seed' : 'Seeds', describeSeeds(seeds)],
        ...(frameTimeLimitMinutes === undefined ? [] : [['Time limit', `${frameTimeLimitMinutes} minutes per frame`] as [string, string]]),
        ['Scripts', scripts.length > 0 ? scripts.join('\n') : 'None'],
        ['Output', `${outputPath}${sequence?.perSeedDirectory ? '\nEach seed in its own folder' : ''}`],
    ]);
}

// Why a job would wait after it's submitted, if it would.
export function describeMissingWorkers(missing: Array<JobType>, environment: Environment): string | undefined {
    if (missing.length === 0) return undefined;
    const work = missing.map(jobType => JOB_TYPE_NAMES[jobType]).join(' or ');
    return `No ${environment} worker that takes ${work} is running, so this job will wait until one starts.`;
}

function describeFrames(job: JobDefinition): string {
    const {seeds, sequence} = job;
    const {total} = new JobPlan(job).countFrames();
    if (!sequence) return `${total} still${total === 1 ? '' : 's'}, one per seed`;
    const sequences = seeds.length === 1 ? '1 sequence' : `${seeds.length} sequences, ${total} frames in total`;
    return `${sequence.frames} at ${sequence.fps} fps, with ${sequence.padding}-digit numbers\n${sequences}`;
}

function describeSeeds(seeds: Array<string>): string {
    const shown = seeds.slice(0, MAX_SEEDS_SHOWN).join(', ');
    return seeds.length > MAX_SEEDS_SHOWN ? `${shown} and ${seeds.length - MAX_SEEDS_SHOWN} more` : shown;
}

function describeScripts({scripts, sequence}: JobDefinition): Array<string> {
    const list = (when: string, items: Array<Script> = []) => (items.length > 0 ? [`${when}: ${items.map(formatScript).join(', ')}`] : []);
    return [
        ...list('Before the job', scripts?.work?.pre),
        // Stills have no sequences, so these don't run for them.
        ...(sequence ? list('Before each sequence', scripts?.sequence?.pre) : []),
        ...list('Before each frame', scripts?.frame?.pre),
        ...list('After each frame', scripts?.frame?.post),
        ...(sequence ? list('After each sequence', scripts?.sequence?.post) : []),
        ...list('After the job', scripts?.work?.post),
    ];
}

function formatScript({path, args = []}: Script): string {
    return [path.split('/').at(-1), ...args].join(' ');
}
