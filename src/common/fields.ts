// Labelled lines with their values lined up. A value can have several lines.
export function formatFields(fields: Array<[label: string, value: string]>): string {
    const width = Math.max(...fields.map(([label]) => label.length)) + 2;
    return fields.map(([label, value]) => `  ${label.padEnd(width)}${value.replaceAll('\n', `\n${' '.repeat(width + 2)}`)}`).join('\n');
}

export function capitalize(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
