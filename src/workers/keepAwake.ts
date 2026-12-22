import {spawn} from 'child_process';

// Stops a Mac going to sleep by itself for as long as this process runs, however it ends.
export function keepAwake(): void {
    if (process.platform !== 'darwin') return;
    // Detached, so Ctrl+C doesn't end it while the worker finishes its current work.
    const caffeinate = spawn('caffeinate', ['-i', '-w', String(process.pid)], {stdio: 'ignore', detached: true});
    caffeinate.on('error', err => console.warn('Could not keep this Mac awake:', err.message));
    caffeinate.unref();
}
