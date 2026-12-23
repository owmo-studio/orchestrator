// Temporal keeps every error in a job's history, and one from artwork or a script can hold a whole shader or log.
export const MAX_ERROR_LENGTH = 2000;
// Enough to say what failed. The rest goes to the end of the output, which usually holds the cause.
const ERROR_START_LENGTH = 200;
const CUT = '\n…\n';

export function shorten(message: string): string {
    if (message.length <= MAX_ERROR_LENGTH) return message;
    return message.slice(0, ERROR_START_LENGTH) + CUT + message.slice(ERROR_START_LENGTH + CUT.length - MAX_ERROR_LENGTH);
}

export function capitalize(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

// Lines that aren't empty. Programs that show progress end their lines with "\r".
export function splitLines(text: string): Array<string> {
    return text
        .split(/[\r\n]+/)
        .map(line => line.trim())
        .filter(Boolean);
}

// Such as "1h 3m 20s", "3m 20s" or "20s".
export function formatDuration(ms: number): string {
    const seconds = Math.round(ms / 1000);
    const parts = [
        [Math.floor(seconds / 3600), 'h'],
        [Math.floor(seconds / 60) % 60, 'm'],
        [seconds % 60, 's'],
    ] as const;
    return parts
        .slice(parts.findIndex(([count, unit]) => count > 0 || unit === 's'))
        .map(([count, unit]) => `${count}${unit}`)
        .join(' ');
}

// Labelled lines with their values lined up. A value can have several lines.
export function formatFields(fields: Array<[label: string, value: string]>): string {
    const width = Math.max(...fields.map(([label]) => label.length)) + 2;
    return fields.map(([label, value]) => `  ${label.padEnd(width)}${value.replaceAll('\n', `\n${' '.repeat(width + 2)}`)}`).join('\n');
}
