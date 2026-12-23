import {logProcessEvent} from '../common/logging';
import {listRunningTasks, stopRunningTasks} from './runningTasks';

// `npm run` passes a terminal's Ctrl+C on a second time, so one press arrives twice.
const REPEATED_SIGNAL_MS = 500;
// Longer than force-stopping a script and Chrome can take.
const STOP_NOW_TIMEOUT_MS = 20 * 1000;

interface Params {
    // Stops taking new work. Work that is already running carries on.
    stopTakingWork: () => void;
    exit?: (code: number) => void;
}

// Ctrl+C once finishes the current work, and twice stops now and hands it back.
export function handleStopSignals({stopTakingWork, exit = code => process.exit(code)}: Params) {
    let phase: 'running' | 'finishing' | 'stopping' = 'running';
    let lastInterrupt = -Infinity;

    function finish() {
        phase = 'finishing';
        stopTakingWork();
        const tasks = listRunningTasks();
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
        logProcessEvent({event: 'worker.stop_signal', data: {signal, phase, tasks: listRunningTasks()}});
        if (signal === 'SIGINT' && phase === 'running') finish();
        else if (phase !== 'stopping') stop();
    }

    // A closed terminal or a stop command from the system won't wait for a long frame.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, onSignal);
}
