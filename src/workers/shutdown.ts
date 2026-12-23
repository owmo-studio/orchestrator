import {hasOpenDriveCalls} from '../common/drives';
import {delay} from '../common/helpers';
import {logProcessEvent} from '../common/logging';
import {describeRunningTasks, stopRunningTasks} from './runningTasks';

// A closed terminal or a stop command from the system won't wait for a long frame, so only Ctrl+C can finish it.
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
// `npm run` passes a terminal's Ctrl+C on a second time, so one press arrives twice.
const REPEATED_SIGNAL_MS = 500;
// Longer than force-stopping a script and Chrome can take.
const STOP_NOW_TIMEOUT_MS = 20 * 1000;
// For file calls that are only slow.
const LEAVE_TIMEOUT_MS = 2000;

interface Params {
    // Stops taking new work. Work that is already running carries on.
    stopTakingWork: () => void;
    exit?: (code: number) => void;
}

// Ends this process, after everything has been cleaned up. Node can't exit while a file call is open, and one on a
// drive that hangs may never end.
export async function leave(code: number): Promise<never> {
    const deadline = Date.now() + LEAVE_TIMEOUT_MS;
    while (hasOpenDriveCalls() && Date.now() < deadline) await delay(50);
    if (!hasOpenDriveCalls()) process.exit(code);
    console.warn("A drive doesn't answer, so this worker ends itself by force. Its work is already stopped.");
    process.kill(process.pid, 'SIGKILL');
    return new Promise(() => {});
}

// Until the worker takes work, any stop signal ends it at once.
export function handleEarlyStopSignals(cleanUp: () => Promise<void>): {isStopping: () => boolean; remove: () => void} {
    let isStopping = false;
    function onSignal(signal: NodeJS.Signals) {
        if (isStopping) return;
        isStopping = true;
        logProcessEvent({event: 'worker.stop_signal', data: {signal, phase: 'starting'}});
        console.log('Stopping.');
        void cleanUp().finally(() => leave(1));
    }
    for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
    return {
        isStopping: () => isStopping,
        remove: () => {
            for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
        },
    };
}

// Ctrl+C once finishes the current work, and twice stops now and hands it back.
export function handleStopSignals({stopTakingWork, exit = code => void leave(code)}: Params) {
    let phase: 'running' | 'finishing' | 'stopping' = 'running';
    let lastInterrupt = -Infinity;

    function finish() {
        phase = 'finishing';
        stopTakingWork();
        const tasks = describeRunningTasks();
        if (tasks.length === 0) return console.log('Stopping.');
        console.log(`Finishing before stopping: ${tasks.join(', ')}.\nPress Ctrl+C again to stop now and hand the work back.`);
    }

    function stop() {
        if (phase === 'running') stopTakingWork();
        phase = 'stopping';
        console.log('Stopping now and handing the work back.');
        stopRunningTasks();
        setTimeout(() => {
            console.error('Some work did not stop in time.');
            exit(1);
        }, STOP_NOW_TIMEOUT_MS).unref();
    }

    function onSignal(signal: NodeJS.Signals) {
        if (signal === 'SIGINT') {
            const now = performance.now();
            if (now - lastInterrupt < REPEATED_SIGNAL_MS) return;
            lastInterrupt = now;
        }
        logProcessEvent({event: 'worker.stop_signal', data: {signal, phase, tasks: describeRunningTasks()}});
        if (signal === 'SIGINT' && phase === 'running') finish();
        else if (phase !== 'stopping') stop();
    }

    for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
}
