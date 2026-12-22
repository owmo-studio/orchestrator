import type {FrameRange} from '../interfaces';

// Reads ranges such as "0-99" or "1,5,10-20".
export function parseFrameRanges(text: string): Array<FrameRange> {
    return text.split(',').map(range => {
        if (!/^\d+(-\d+)?$/.test(range)) throw new Error(`"${range}" is not a frame or a range such as 0-99`);
        const [start, end = start] = range.split('-').map(Number);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw new Error(`"${range}" has a frame number that is too large`);
        if (start > end) throw new Error(`"${range}" is reversed. Use ${end}-${start}`);
        return {start, end};
    });
}

// Digits needed to write the highest frame number, so that file names sort in frame order.
export function getMinimumPadding(ranges: Array<FrameRange>): number {
    return String(Math.max(...ranges.map(range => range.end))).length;
}
