import {useCallback, useEffect, useRef, useState} from 'react';
import {messageOf} from './api';

export interface Polled<T> {
    value: T | undefined;
    error: string | undefined;
    refresh: () => void;
}

// Asks again a while after each answer, so a slow server never gets a pile of questions. Keeps the last value when one fails.
export function usePoll<T>(ask: () => Promise<T>, interval: number, isOn = true): Polled<T> {
    const [state, setState] = useState<{value?: T; error?: string}>({});
    const restart = useRef(() => {});
    useEffect(() => {
        if (!isOn) return;
        let run = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const poll = async () => {
            clearTimeout(timer);
            const own = ++run;
            const answer = await ask().then(
                value => ({value, error: undefined}),
                (err: unknown) => ({error: messageOf(err)}),
            );
            // A newer question has started, or nobody needs the answer.
            if (own !== run) return;
            setState(last => ({...last, ...answer}));
            timer = setTimeout(() => void poll(), interval);
        };
        restart.current = () => void poll();
        void poll();
        return () => {
            run = -1;
            clearTimeout(timer);
            restart.current = () => {};
        };
    }, [ask, interval, isOn]);
    return {value: state.value, error: state.error, refresh: useCallback(() => restart.current(), [])};
}
