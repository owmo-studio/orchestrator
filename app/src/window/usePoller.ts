import {useEffect, useState, useSyncExternalStore} from 'react';
import {Poller, type Polled} from './poller';

// Asks while it's on. When it's turned on again, the last known answer is there at once, and a new question goes out.
export function usePoller<T>(ask: () => Promise<T>, interval: number, isOn: boolean): Polled<T> & {refresh: () => void} {
    const [poller] = useState(() => new Poller(ask, interval));
    useEffect(() => {
        if (!isOn) return;
        poller.start();
        return () => poller.stop();
    }, [poller, isOn]);
    const state = useSyncExternalStore(poller.subscribe, poller.getState);
    const [refresh] = useState(() => () => poller.refresh());
    return {...state, refresh};
}
