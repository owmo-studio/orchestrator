import type {TaskKind} from '../../../src/client';

// Tells scripts and renders apart by shape, because a color only ever means a state.
export function TaskIcon({kind}: {kind: TaskKind}) {
    if (kind === 'setup') return null;
    const isScript = kind === 'script';
    return (
        <svg
            role="img"
            aria-label={isScript ? 'Script' : 'Render'}
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            stroke="currentColor"
            strokeWidth={isScript ? 1.5 : 1.2}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="flex-none text-zinc-300"
        >
            {isScript ? (
                <path d="M2.5 3.5 6 7l-3.5 3.5M7.5 10.5h4" />
            ) : (
                <>
                    <rect x="1.5" y="2.5" width="11" height="9" rx="1.2" />
                    <path d="m2 10 3-3.2 2.2 2.2 1.8-1.7 3 2.7" />
                    <circle cx="9.3" cy="5.2" r=".7" fill="currentColor" stroke="none" />
                </>
            )}
        </svg>
    );
}
