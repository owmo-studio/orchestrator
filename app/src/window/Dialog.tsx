import {useEffect, useRef, type ReactNode} from 'react';

interface Props {
    title: string;
    children: ReactNode;
    confirm: string;
    dangerous?: boolean;
    dismiss?: string;
    onConfirm: () => void;
    onClose: () => void;
}

export function Dialog({title, children, confirm, dangerous, dismiss = 'Keep as is', onConfirm, onClose}: Props) {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => ref.current?.showModal(), []);
    return (
        <dialog
            ref={ref}
            aria-label={title}
            onClose={onClose}
            className="m-auto w-[520px] max-w-[90vw] rounded-2xl border border-white/10 bg-[#1b2029] p-6 text-zinc-200 shadow-2xl backdrop:bg-black/60"
        >
            <form
                className="flex flex-col gap-4"
                onSubmit={event => {
                    event.preventDefault();
                    onConfirm();
                }}
            >
                <h2 className="text-lg font-medium">{title}</h2>
                <div className="flex flex-col gap-3 text-[13px] leading-relaxed text-zinc-300">{children}</div>
                <div className="flex justify-end gap-2">
                    <button type="button" autoFocus={dangerous} className="button" onClick={onClose}>
                        {dismiss}
                    </button>
                    <button type="submit" className={`button ${dangerous ? 'button-danger' : 'button-primary'}`}>
                        {confirm}
                    </button>
                </div>
            </form>
        </dialog>
    );
}

export function DialogList({items}: {items: Array<{name: string; text: string}>}) {
    return (
        <ul className="max-h-48 overflow-auto rounded-lg border border-white/10 text-xs">
            {items.map(({name, text}, i) => (
                <li key={i} className="flex justify-between gap-4 border-b border-white/5 px-3 py-2 last:border-0">
                    <span>{name}</span>
                    <span className="text-right text-zinc-400">{text}</span>
                </li>
            ))}
        </ul>
    );
}
