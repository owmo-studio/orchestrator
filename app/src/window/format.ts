import type {JobDefinition, WorkerLimits} from '../../../src/client';

export function plural(count: number, word: string): string {
    return `${count.toLocaleString('en')} ${word}${count === 1 ? '' : 's'}`;
}

// Such as "12 h 28 m", "1 m 12 s" or "20 s".
export function formatDuration(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds} s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
    const minutes = Math.round(seconds / 60);
    return `${Math.floor(minutes / 60)} h ${minutes % 60} m`;
}

// For guesses, where seconds would claim too much.
export function formatEstimate(ms: number): string {
    return ms < 60_000 ? '< 1 m' : formatDuration(Math.round(ms / 60_000) * 60_000).replace(' 0 s', '');
}

export function formatDate(time: string, now: Date = new Date()): string {
    const date = new Date(time);
    const clock = date.toLocaleTimeString('en-GB', {hour: '2-digit', minute: '2-digit'});
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (date.toDateString() === now.toDateString()) return `Today ${clock}`;
    if (date.toDateString() === yesterday.toDateString()) return `Yesterday ${clock}`;
    return `${date.toLocaleDateString('en-GB', {day: 'numeric', month: 'short'})} ${clock}`;
}

// Such as "0–71" or "1, 5, 10–20", in the order given.
export function formatNumbers(numbers: Array<number>, maxParts = 3): string {
    const parts: Array<[first: number, last: number]> = [];
    for (const number of numbers) {
        const part = parts.at(-1);
        if (part && number === part[1] + 1) part[1] = number;
        else parts.push([number, number]);
    }
    const shown = parts.slice(0, maxParts).map(([first, last]) => (first === last ? `${first}` : `${first}–${last}`));
    return shown.join(', ') + (parts.length > maxParts ? ' …' : '');
}

export function getFileName(path: string): string {
    return path.split('/').filter(Boolean).at(-1) ?? path;
}

// The project is the folder that holds the job's own folder.
export function getProject(outputPath: string): string {
    return outputPath.split('/').filter(Boolean).at(-2) ?? '';
}

// The tags of the jobs a worker executes, most important first, such as "Dedicated, General".
export function listTags({execute}: WorkerLimits): string {
    return execute.map(tag => tag.charAt(0).toUpperCase() + tag.slice(1)).join(', ') || '–';
}

// The address of a page, or the commit or folder that the job brought along.
export function nameArtwork(artwork: JobDefinition['renderer']): string {
    if ('url' in artwork) return artwork.url;
    const page = artwork.page === '/' ? '' : ` ${artwork.page}`;
    if ('folder' in artwork) return `${artwork.folder}${page}`;
    const {repo, ref} = artwork.commit;
    return `${getFileName(repo).replace(/\.git$/, '')}, commit ${ref.slice(0, 7)}${page}`;
}
