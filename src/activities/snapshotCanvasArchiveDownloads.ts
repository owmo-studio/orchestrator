import * as activity from '@temporalio/activity';
import type {ConsoleMessage, HTTPResponse, Protocol} from 'puppeteer';
import fs from 'fs';
import path from 'path';
import {MAX_RENDER_DURATION_MS} from '../constants';
import {callDrive, requireDrive} from '../common/drives';
import {assertDirectoryWritable, composeEngineConfigURL, createZipArchive} from '../common/helpers';
import {assertCompletePng} from '../common/png';
import {Chrome} from '../capture/chrome';
import {startEveryDownload} from '../capture/downloads';
import {hostFolder} from '../capture/fileServer';
import {withPayload} from '../capture/payloads';
import {publishFile} from '../capture/publish';
import type {RenderFrame, TaskOrigin} from '../interfaces';
import type {TaskResult} from '../jobs/types';
import {confirmWanted, runTask, type RunningTask} from '../workers/runningTasks';
import type {TaskLog} from '../workers/taskLog';
import {WorkerRun} from '../workers/workerRun';

interface Output {
    timeToRender: string;
    screenshot: string;
    archive: string;
}

const HEARTBEAT_INTERVAL_MS = 5000;
// Chrome usually takes milliseconds, but a busy machine can take much longer.
const DOWNLOAD_START_TIMEOUT_MS = 30_000;
// A page's server that has gone away can leave a connection open without ever answering.
const ANSWER_TIMEOUT_MS = 2 * 60 * 1000;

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

export async function snapshotCanvasArchiveDownloads(params: RenderFrame, origin: TaskOrigin): Promise<Output & TaskResult> {
    const frame = params.frame.isPadded ? ` frame ${params.frame.index}` : '';
    return runTask({...origin, label: `capture ${params.seed}${frame}`}, (signal, task) => capture(params, signal, task));
}

async function capture(params: RenderFrame, signal: AbortSignal, task: RunningTask): Promise<Output> {
    const context = activity.Context.current();

    const sendHeartbeat = () => context.heartbeat({waitingFor: task.waitingFor});
    const heartbeat = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
    const onWaiting = (missing: string | null) => {
        task.waitingFor = missing;
        sendHeartbeat();
        task.log.waitingToSave(missing);
    };
    let directory: string | undefined;
    try {
        await requireDrive(params.outputRootPath);
        await callDrive(() => assertDirectoryWritable(params.outputRootPath));
        directory = WorkerRun.current.makeCaptureDirectory();
        const {timeToRender, png, zip} = await renderArtwork(params, directory, signal, task);

        // Chrome has closed by now, and the time spent here doesn't count towards the render limit.
        const frameSuffix = params.frame.isPadded ? `.${String(params.frame.index).padStart(params.frame.padding, '0')}` : '';
        const basename = path.join(params.outputRootPath, params.seed + frameSuffix);
        const archive = zip ? basename + '.zip' : '';
        const options = {signal, onWaiting, confirm: () => confirmWanted(task, signal)};
        if (zip) await publishFile(zip, archive, options);
        const screenshot = basename + '.png';
        await publishFile(png, screenshot, options);

        return {timeToRender, screenshot, archive};
    } catch (err) {
        throw signal.aborted ? signal.reason : err;
    } finally {
        clearInterval(heartbeat);
        if (directory) fs.rmSync(directory, {recursive: true, force: true});
    }
}

function showConsole(message: ConsoleMessage, log: TaskLog): void {
    if (message.type() !== 'error') return log.progress(message.text());
    const {url = ''} = message.location();
    // Chrome asks for this by itself, and most artwork has none.
    if (url.endsWith('/favicon.ico')) return;
    // Chrome doesn't say which file is missing.
    log.problem(message.text().startsWith('Failed to load resource') ? `${message.text()} ${url}` : message.text());
}

interface Rendered {
    timeToRender: string;
    png: string;
    // Only when the artwork downloaded files.
    zip?: string;
}

// Files that came with the job are hosted for as long as this frame renders.
async function renderArtwork(params: RenderFrame, directory: string, signal: AbortSignal, {jobId, log}: RunningTask): Promise<Rendered> {
    const {url, payloadPath} = params;
    if (!payloadPath) return render(params, directory, signal, log);
    return withPayload(payloadPath, jobId, signal, async folder => {
        const server = await hostFolder(folder);
        try {
            return await render({...params, url: server.address + url}, directory, signal, log);
        } finally {
            await server.close();
        }
    });
}

// Renders in a new Chrome and leaves the finished files in the folder.
async function render(params: RenderFrame, directory: string, signal: AbortSignal, log: TaskLog): Promise<Rendered> {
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
    const started = Date.now();
    const duration = Math.max(1000, Math.min(params.timeout, MAX_RENDER_DURATION_MS));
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

    let answerTimer: NodeJS.Timeout | undefined;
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
        await wait('install download starter', () => page.evaluateOnNewDocument(startEveryDownload));
        page.on('console', message => showConsole(message, log));
        await wait('setCacheEnabled', () => page.setCacheEnabled(false));
        await wait('setViewport', () => page.setViewport({width: params.width, height: params.height, deviceScaleFactor: 1}));
        // Only the first answer has this limit, because artwork can render for hours before the page counts as loaded.
        answerTimer = setTimeout(() => interrupt(new Error(`The page didn't answer within ${ANSWER_TIMEOUT_MS / 60_000} minutes`)), ANSWER_TIMEOUT_MS);
        page.on('response', (answer: HTTPResponse) => {
            if (answer.request().isNavigationRequest() && answer.frame() === page.mainFrame()) clearTimeout(answerTimer);
        });
        const response = await wait('goto', () => page.goto(url, {timeout: 0, waitUntil: 'domcontentloaded'}));
        clearTimeout(answerTimer);
        // An error page never reports that it's done.
        if (response && response.status() >= 400) throw new Error(`The page answered with HTTP ${response.status()} ${response.statusText()}`.trimEnd());

        // evaluate reads only the main frame and transfers the plain terminal payload.
        const status = await wait('render-complete wait', () => page.evaluate(() => window.owmoRenderStatus));
        if (status?.type !== 'status') throw new RendererError('Missing renderer status');
        if (status.data === 'error') throw new RendererError(status.message);
        if (status.data === 'cancelled') throw new RendererCancelled('Renderer cancelled');
        if (status.data !== 'done') throw new RendererError('Unknown renderer status');

        // CDP announces downloads independently of the page's terminal message.
        await allowDownloadAnnouncements(100);
        const requested = await wait('count downloads', () => page.evaluate(() => window.owmoRequestedDownloads));
        const startDeadline = Date.now() + DOWNLOAD_START_TIMEOUT_MS;
        while (downloads.size < requested) {
            if (Date.now() >= startDeadline) throw new RendererError(`Chrome started only ${downloads.size} of the artwork's ${requested} downloads`);
            await allowDownloadAnnouncements(100);
        }
        if (downloads.size) {
            await allowDownloadAnnouncements(1000);
            // Map iteration also visits downloads announced while an earlier one is pending.
            await wait('download wait', async () => {
                for (const download of downloads.values()) await download.completed;
            });
        }
        client.off('Browser.downloadWillBegin', onDownload);

        const zip = downloads.size ? path.join(directory, 'archive.zip') : undefined;
        if (zip) {
            const files = new Set<string>();
            for (const [guid, download] of downloads) {
                const file = path.join(downloadPath, download.filename);
                fs.renameSync(path.join(downloadPath, guid), file);
                files.add(file);
            }
            await wait('createZipArchive', () => createZipArchive([...files], zip));
        }
        const canvas = await wait('capture canvas', () =>
            page.evaluate(() => {
                const canvas = document.querySelector('canvas');
                if (!canvas) throw new Error('Final render canvas is missing');
                // Chrome returns "data:," when it can't save the canvas.
                return {width: canvas.width, height: canvas.height, data: canvas.toDataURL('image/png').split(',')[1]};
            }),
        );
        const image = Buffer.from(canvas.data, 'base64');
        assertCompletePng(image, canvas.width, canvas.height);
        const png = path.join(directory, 'capture.png');
        fs.writeFileSync(png, image);
        checkActive();

        const seconds = Math.floor((Date.now() - started) / 1000);
        return {timeToRender: `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`, png, zip};
    } catch (err) {
        throw failure ?? err;
    } finally {
        clearTimeout(deadline);
        clearTimeout(answerTimer);
        clearTimeout(announcementTimer);
        signal.removeEventListener('abort', onAbort);
        try {
            await chrome?.close();
        } catch (err) {
            // The frame is what counts, so trouble closing Chrome doesn't fail it.
            log.write(`could not close Chrome: ${String(err)}`);
        }
    }
}
