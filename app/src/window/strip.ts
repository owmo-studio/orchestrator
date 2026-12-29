import type {FrameCounts, Task, TaskState} from '../../../src/client';
import {CHUNK_SIZE, getFrameStates, type FrameView} from './frameList';

// About as many as there are pixels. With more frames than this, each part of a strip stands for several.
const MAX_PARTS = 100;
// What a part shows when its frames differ. It only looks done when all of them are.
const MOST_IMPORTANT_FIRST: Array<TaskState> = ['failing', 'running', 'waiting', 'skipped', 'done'];

// Frames next to each other with the same state, so that a long sequence stays small.
export interface Run {
    state: TaskState;
    count: number;
}

// `start` and `size` are shares of the whole strip.
export interface Part {
    state: TaskState;
    start: number;
    size: number;
}

export const isUniform = ({total, waiting, done, skipped}: FrameCounts) => [waiting, done, skipped].includes(total);

// Without the place of each frame, this shows how many there are of each kind.
export function stripOfCounts({total, done, failing, skipped}: FrameCounts): Array<Run> {
    return joinRuns([
        {state: 'done', count: done},
        {state: 'failing', count: failing},
        {state: 'skipped', count: skipped},
        {state: 'waiting', count: total - done - failing - skipped},
    ]);
}

export const stripOfStates = (states: Array<TaskState>) => joinRuns(states.map(state => ({state, count: 1})));

// Every frame of a list at its own place, as far as that is known.
export function stripOfFrames(counts: FrameCounts, view: FrameView | undefined, live: Map<number, Array<Task>>): Array<Run> {
    if (isUniform(counts) || !view || !view.isKnown) return stripOfCounts(counts);
    const {frames} = view.layout;
    return joinRuns(
        Array.from(view.chunks).flatMap((_, i) => {
            const size = Math.min(CHUNK_SIZE, frames.length - i * CHUNK_SIZE);
            // A chunk that changed a moment ago may still be on its way.
            return getFrameStates(view, i, live)?.map(state => ({state, count: 1})) ?? [{state: 'waiting' as const, count: size}];
        }),
    );
}

// Work that was handed out but that no worker has started is still waiting.
export function joinRuns(runs: Array<Run>): Array<Run> {
    const joined: Array<Run> = [];
    for (const {state: own, count} of runs) {
        const state = own === 'queued' ? 'waiting' : own;
        const last = joined.at(-1);
        if (last?.state === state) last.count += count;
        else if (count > 0) joined.push({state, count});
    }
    return joined;
}

export function drawStrip(runs: Array<Run>): Array<Part> {
    const total = runs.reduce((sum, {count}) => sum + count, 0);
    const length = Math.min(total, MAX_PARTS);
    const parts: Array<Part> = [];
    let run = 0;
    // The first frame after the current run.
    let end = runs[0]?.count ?? 0;
    for (let i = 0; i < length; i++) {
        const last = Math.floor(((i + 1) * total) / length);
        const states = new Set([runs[run].state]);
        while (end < last) {
            end += runs[++run].count;
            states.add(runs[run].state);
        }
        const state = MOST_IMPORTANT_FIRST.find(other => states.has(other))!;
        const previous = parts.at(-1);
        if (previous?.state === state) previous.size += 1 / length;
        else parts.push({state, start: i / length, size: 1 / length});
        // The next part starts with the next run when this one ended right here.
        if (end === last && run < runs.length - 1) end += runs[++run].count;
    }
    return parts;
}
