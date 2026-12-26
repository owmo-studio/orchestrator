import {STATE_NAMES, type RowState} from './tree';

// The shape differs too, so a problem doesn't stand out by colour alone.
const LOOKS: Record<RowState, {text: string; dot: string}> = {
    attention: {text: 'text-red-300', dot: 'rounded-[1px] bg-red-400 border-red-400'},
    failing: {text: 'text-red-300', dot: 'rounded-[1px] bg-red-400 border-red-400'},
    failed: {text: 'text-red-300', dot: 'rounded-[1px] bg-red-400 border-red-400'},
    rendering: {text: 'text-violet-300', dot: 'rounded-full bg-violet-400 border-violet-400'},
    running: {text: 'text-violet-300', dot: 'rounded-full bg-violet-400 border-violet-400'},
    paused: {text: 'text-amber-300', dot: 'rounded-full bg-amber-400 border-amber-400'},
    done: {text: 'text-blue-300', dot: 'rounded-full bg-blue-400 border-blue-400'},
    waiting: {text: 'text-zinc-400', dot: 'rounded-full border-zinc-500'},
    cancelling: {text: 'text-zinc-400', dot: 'rounded-full border-zinc-500'},
    skipped: {text: 'text-zinc-400', dot: 'rounded-full border-zinc-500'},
    cancelled: {text: 'text-zinc-400', dot: 'rounded-full border-zinc-500'},
};

export function StateLabel({state}: {state: RowState}) {
    const {text, dot} = LOOKS[state];
    return (
        <span className={`inline-flex items-center gap-2 ${text}`}>
            <span aria-hidden className={`size-[7px] flex-none border-[1.5px] ${dot}`} />
            {STATE_NAMES[state]}
        </span>
    );
}
