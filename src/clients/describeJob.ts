import type {Environment} from '../common/environment';
import {capitalize, formatFields} from '../common/text';
import type {Script} from '../interfaces';
import {JobPlan} from '../jobs/plan';
import type {Artwork, JobDefinition} from '../jobs/types';

const MAX_SEEDS_SHOWN = 5;

// Everything a job is about to do, to check before it's submitted.
export function describeJob(job: JobDefinition, environment: Environment, address: string): string {
    const {name, priority, tag, seeds, sequence, width, height, renderer, frameTimeLimitMinutes, outputPath} = job;
    const scripts = describeScripts(job);
    return formatFields([
        ['Environment', `${capitalize(environment)}, ${address}`],
        ['Name', name],
        ['Priority', capitalize(priority)],
        ['Tag', capitalize(tag)],
        ...describeArtwork(renderer),
        ['Size', `${width} × ${height} px, pixel ratio ${renderer.devicePixelRatio}`],
        ['Frames', describeFrames(job)],
        [seeds.length === 1 ? 'Seed' : 'Seeds', describeSeeds(seeds)],
        ...(frameTimeLimitMinutes === undefined ? [] : [['Time limit', `${frameTimeLimitMinutes} minutes per frame`] as [string, string]]),
        ['Scripts', scripts.length > 0 ? [...(job.scripts?.name ? [job.scripts.name] : []), ...scripts].join('\n') : 'None'],
        ['Output', `${outputPath}${sequence?.perSeedDirectory ? '\nEach seed in its own folder' : ''}`],
    ]);
}

function describeArtwork(artwork: Artwork): Array<[label: string, value: string]> {
    if ('url' in artwork) return [['URL', artwork.url]];
    if ('folder' in artwork) {
        return [
            ['Folder', artwork.folder],
            ['Page', artwork.page],
        ];
    }
    const {repo, ref, build, folder} = artwork.commit;
    return [
        ['Commit', `${ref}\nfrom ${repo}`],
        ['Build', build ?? 'None'],
        ['Host', folder ?? 'The whole repo'],
        ['Page', artwork.page],
    ];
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
