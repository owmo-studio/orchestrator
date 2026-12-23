import * as activity from '@temporalio/activity';
import type {Protocol} from 'puppeteer';
import fs from 'fs';
import path from 'path';
import {MAX_RENDER_DURATION_MS} from '../constants';
import {assertDirectoryWritable, composeEngineConfigURL, createZipArchive} from '../common/helpers';
import {logActivity} from '../common/logging';
import {assertCompletePng} from '../common/png';
import {Chrome} from '../capture/chrome';
import {RenderFrame} from '../interfaces';
import type {TaskResult} from '../jobs/types';
import {runTask} from '../workers/runningTasks';
import {WorkerRun} from '../workers/workerRun';

interface Output {
    timeToRender: string;
    screenshot: string;
    archive: string;
}

type TerminalStatus = {type: 'status'; data: 'done' | 'cancelled'} | {type: 'status'; data: 'error'; message: string};

declare global {
    interface Window {
        owmoRenderStatus: Promise<TerminalStatus>;
    }
}

// Puppeteer serializes this function into each new document before artwork runs.
function listenForRenderStatus() {
    if (window !== window.top) return;
    window.owmoRenderStatus = new Promise(resolve => {
        function onMessage(event: MessageEvent) {
            if (!event.isTrusted || event.source !== window || event.origin !== window.origin) return;
            const status = event.data;
            if (status?.type !== 'status') return;
            if (status.data === 'error' && typeof status.message === 'string') {
                resolve({type: 'status', data: 'error', message: status.message});
            } else if (status.data === 'done' || status.data === 'cancelled') {
                resolve({type: 'status', data: status.data});
            } else {
                return;
            }
            window.removeEventListener('message', onMessage);
        }
        window.addEventListener('message', onMessage);
    });
}

class RendererError extends Error {
    override name = 'RendererError';
}
class RendererCancelled extends Error {
    override name = 'RendererCancelled';
}
class PageScriptError extends Error {
    override name = 'PageScriptError';
}

function pad(num: number) {
    return num < 10 ? '0' + num : num;
}

export async function snapshotCanvasArchiveDownloads(params: RenderFrame): Promise<Output & TaskResult> {
    const frame = params.frame.isPadded ? ` frame ${params.frame.index}` : '';
    return runTask(`capture ${params.seed}${frame}`, signal => capture(params, signal));
}

async function capture(params: RenderFrame, signal: AbortSignal): Promise<Output> {
    const context = activity.Context.current();
    const log = (type: 'info' | 'warn' | 'error', status: string, message?: string, data?: object) =>
        logActivity({context, type, label: 'snapshotCanvasArchiveDownloads', status, message, data});
    log('info', 'INVOKED', undefined, params);

    const url = composeEngineConfigURL(params.url, {
        seed: params.seed,
        renderMethod: 'offline',
        frame: params.frame.index,
        framerate: params.frame.fps,
        fitMode: 'exact',
        width: params.width,
        height: params.height,
        devicePixelRatio: params.devicePixelRatio,
        keepCanvasOnDestroy: true,
    });
    const frameSuffix = params.frame.isPadded ? `.${String(params.frame.index).padStart(params.frame.padding, '0')}` : '';
    const basename = path.join(params.outputRootPath, params.seed + frameSuffix);
    const started = Date.now();
    const duration = Math.max(1000, Math.min(params.timeout, MAX_RENDER_DURATION_MS[params.captureType]));
    let stage = 'launch Chrome';
    const timeoutError = () => new Error(`${stage} exceeded render timeout of ${duration}ms`);
    let rejectWait!: (err: Error) => void;
    const interrupted = new Promise<never>((_, reject) => {
        rejectWait = reject;
    });
    // Events can arrive between awaited stages, including during cleanup.
    void interrupted.catch(() => {});
    let failure: Error | undefined;
    function interrupt(error: Error) {
        failure ??= error;
        rejectWait(failure);
    }
    function checkActive() {
        signal.throwIfAborted();
        if (failure) throw failure;
        if (Date.now() - started >= duration) throw timeoutError();
    }
    async function wait<T>(label: string, operation: () => Promise<T>): Promise<T> {
        stage = label;
        checkActive();
        return Promise.race([operation(), interrupted]);
    }
    const onAbort = () => interrupt(signal.reason);
    signal.addEventListener('abort', onAbort, {once: true});
    const deadline = setTimeout(() => interrupt(timeoutError()), duration);
    const heartbeat = setInterval(() => {
        try {
            context.heartbeat();
        } catch (err) {
            interrupt(err instanceof Error ? err : new Error(String(err)));
        }
    }, 5000);

    let announcementTimer: NodeJS.Timeout | undefined;
    function allowDownloadAnnouncements(ms: number) {
        return wait(
            'download announcements',
            () =>
                new Promise<void>(resolve => {
                    announcementTimer = setTimeout(resolve, ms);
                }),
        );
    }

    let chrome: Chrome | undefined;
    let staging: string | undefined;
    const downloads = new Map<string, {filename: string; completed: Promise<void>; complete: () => void}>();
    function onDownload({guid, suggestedFilename}: Protocol.Browser.DownloadWillBeginEvent) {
        let complete!: () => void;
        const completed = new Promise<void>(resolve => {
            complete = resolve;
        });
        downloads.set(guid, {filename: path.basename(params.seed) + '.' + path.basename(suggestedFilename), completed, complete});
    }
    function onProgress({guid, state}: Protocol.Browser.DownloadProgressEvent) {
        const download = downloads.get(guid);
        if (!download) return;
        if (state === 'completed') download.complete();
        if (state === 'canceled') interrupt(new Error(`Download canceled for guid=${guid}`));
    }

    const onPageError = (err: unknown) => interrupt(new PageScriptError(`Artwork page error: ${err instanceof Error ? err.message : String(err)}`));
    const onCrash = (err: Error) => interrupt(new Error(`Page crashed: ${err.message}`));
    const onClose = () => interrupt(new Error('Target closed during render'));
    const onDisconnect = () => interrupt(new Error('Chrome closed during render'));

    try {
        checkActive();
        assertDirectoryWritable(params.outputRootPath);
        staging = WorkerRun.current.makeStagingDirectory(params.outputRootPath);
        const directory = staging;
        const downloadPath = path.join(directory, 'downloads');
        fs.mkdirSync(downloadPath);

        const ownedChrome = new Chrome();
        chrome = ownedChrome;
        const browser = await wait('launch Chrome', () => ownedChrome.launch());
        browser.on('disconnected', onDisconnect);
        const page = await wait('newPage', () => browser.newPage());
        page.on('pageerror', onPageError);
        page.on('error', onCrash);
        page.on('close', onClose);
        const client = await wait('createCDPSession', () => browser.target().createCDPSession());
        client.on('Browser.downloadWillBegin', onDownload);
        client.on('Browser.downloadProgress', onProgress);
        await wait('setDownloadBehavior', () =>
            client.send('Browser.setDownloadBehavior', {
                behavior: 'allowAndName',
                downloadPath,
                eventsEnabled: true,
            }),
        );
        await wait('install render listener', () => page.evaluateOnNewDocument(listenForRenderStatus));
        page.on('console', message => log('info', 'CONSOLE', message.text()));
        await wait('setCacheEnabled', () => page.setCacheEnabled(false));
        await wait('setViewport', () => page.setViewport({width: params.width, height: params.height, deviceScaleFactor: 1}));
        await wait('goto', () => page.goto(url, {timeout: 0, waitUntil: 'domcontentloaded'}));

        // evaluate reads only the main frame and transfers the plain terminal payload.
        const status = await wait('render-complete wait', () => page.evaluate(() => window.owmoRenderStatus));
        if (status?.type !== 'status') throw new RendererError('Missing renderer status');
        if (status.data === 'error') throw new RendererError(status.message);
        if (status.data === 'cancelled') throw new RendererCancelled('Renderer cancelled');
        if (status.data !== 'done') throw new RendererError('Unknown renderer status');

        // CDP announces downloads independently of the page's terminal message.
        await allowDownloadAnnouncements(100);
        if (downloads.size) {
            await allowDownloadAnnouncements(1000);
            // Map iteration also visits downloads announced while an earlier one is pending.
            await wait('download wait', async () => {
                for (const download of downloads.values()) await download.completed;
            });
        }
        client.off('Browser.downloadWillBegin', onDownload);

        if (downloads.size) {
            const files = new Set<string>();
            for (const [guid, download] of downloads) {
                const file = path.join(downloadPath, download.filename);
                fs.renameSync(path.join(downloadPath, guid), file);
                files.add(file);
            }
            await wait('createZipArchive', () => createZipArchive([...files], path.join(directory, 'archive.zip')));
        }
        const canvas = await wait('capture canvas', () =>
            page.evaluate(() => {
                const canvas = document.querySelector('canvas');
                if (!canvas) throw new Error('Final render canvas is missing');
                // Chrome returns "data:," when it can't save the canvas.
                return {width: canvas.width, height: canvas.height, data: canvas.toDataURL('image/png').split(',')[1]};
            }),
        );
        const png = Buffer.from(canvas.data, 'base64');
        assertCompletePng(png, canvas.width, canvas.height);
        fs.writeFileSync(path.join(directory, 'capture.png'), png);

        // Publish before closing Chrome, so trouble closing it can't discard the finished frame.
        checkActive();
        const archive = downloads.size ? basename + '.zip' : '';
        if (archive) fs.renameSync(path.join(directory, 'archive.zip'), archive);
        const screenshot = basename + '.png';
        fs.renameSync(path.join(directory, 'capture.png'), screenshot);

        const seconds = Math.floor((Date.now() - started) / 1000);
        const timeToRender = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
        const result = {timeToRender, screenshot, archive};
        log('info', 'COMPLETED', undefined, result);
        return result;
    } catch (err) {
        const error = signal.aborted ? signal.reason : (failure ?? err);
        const status = signal.aborted ? 'TERMINATED' : error instanceof RendererCancelled ? 'RENDERER_CANCELLED' : 'ERROR';
        log(signal.aborted ? 'warn' : 'error', status, String(error), error instanceof Error ? {stack: error.stack} : undefined);
        throw error;
    } finally {
        clearTimeout(deadline);
        clearTimeout(announcementTimer);
        signal.removeEventListener('abort', onAbort);
        const cleanup = async (label: string, operation: () => unknown) => {
            try {
                await operation();
            } catch (err) {
                log('warn', 'CLEANUP_FAILED', `${label}: ${String(err)}`);
            }
        };
        await cleanup('close Chrome', async () => {
            if ((await chrome?.close()) === 'force-stopped') log('warn', 'CHROME_FORCE_STOPPED', 'Chrome did not close within 5 seconds.');
        });
        await cleanup('remove capture folder', () => staging && WorkerRun.current.removeStagingDirectory(staging));
        clearInterval(heartbeat);
    }
}
