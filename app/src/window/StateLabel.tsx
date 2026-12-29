import type {TaskState} from '../../../src/client';
import {STATE_NAMES, type RowState} from './tree';

// A color only ever means a state, and it's the same one everywhere.
export const STATE_COLORS: Record<TaskState, string> = {
    failing: 'bg-red-500',
    running: 'bg-orange-400',
    done: 'bg-blue-400',
    skipped: 'bg-zinc-400',
    queued: 'bg-[#4b4b55]',
    // Darker than queued, which is closer to running, and still lighter than what is behind it.
    waiting: 'bg-[#2b2c33]',
};

// The shape differs too, so nothing is told apart by color alone.
const ROUND = 'size-[7px] rounded-full';
const SQUARE = 'size-[7px] rounded-[1px]';
const EMPTY = `${ROUND} border-[1.5px] border-zinc-400`;
const LOOKS: Record<RowState, {text: string; dot: string}> = {
    failing: {text: 'text-red-300', dot: `${SQUARE} ${STATE_COLORS.failing}`},
    failed: {text: 'text-red-300', dot: `${SQUARE} ${STATE_COLORS.failing}`},
    running: {text: 'text-orange-300', dot: `${ROUND} ${STATE_COLORS.running}`},
    done: {text: 'text-blue-300', dot: `${ROUND} ${STATE_COLORS.done}`},
    skipped: {text: 'text-zinc-400', dot: `${ROUND} ${STATE_COLORS.skipped}`},
    // Two bars, like a pause button.
    paused: {text: 'text-zinc-100', dot: 'h-2 w-[7px] border-x-2 border-zinc-100'},
    queued: {text: 'text-zinc-300', dot: `${ROUND} bg-zinc-300`},
    waiting: {text: 'text-[#82828c] group-aria-selected:text-zinc-300', dot: `${ROUND} border-[1.5px] border-zinc-600 group-aria-selected:border-zinc-400`},
    cancelling: {text: 'text-zinc-400', dot: EMPTY},
    cancelled: {text: 'text-zinc-400', dot: EMPTY},
};

export function StateLabel({state}: {state: RowState}) {
    const {text, dot} = LOOKS[state];
    return (
        <span className={`inline-flex items-center gap-2 ${text}`}>
            <span aria-hidden className={`flex-none ${dot}`} />
            {STATE_NAMES[state]}
        </span>
    );
}
