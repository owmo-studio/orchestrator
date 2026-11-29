import * as activity from '@temporalio/activity';
import type {Browser, CDPSession, Page, Protocol} from 'puppeteer';
import fs from 'fs';
import path from 'path';
import {MAX_RENDER_DURATION_MS} from '../constants';
import {assertDirectoryWritable, composeEngineConfigURL, createZipArchive} from '../common/helpers';
import {logActivity} from '../common/logging';
import {RenderFrame} from '../interfaces';
import {BrowserManager} from '../managers/browser.manager';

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

function shouldRestartBrowserAfterError(err: unknown): boolean {
    if (!(err instanceof Error) || err instanceof RendererError || err instanceof RendererCancelled || err instanceof PageScriptError) return false;

    const message = err.message ?? '';
    const name = err.name ?? '';

    if (/Output path unavailable/i.test(message)) return false;
    if (/Navigating frame was detached|LifecycleWatcher disposed|Execution context was destroyed/i.test(message)) return true;
    if (/ProtocolError/i.test(name)) return true;
    if (/Page\.navigate timed out/i.test(message)) return true;
    if (/Browser connect timeout/i.test(message)) return true;
    if (/exceeded render timeout/i.test(message)) return true;
    if (/Target crashed/i.test(message)) return true;
    if (/Target closed/i.test(message)) return true;
    if (/Page crashed/i.test(message)) return true;
    if (/Browser closed/i.test(message)) return true;
    if (/Session closed/i.test(message)) return true;
    if (/Cannot find context with specified id/i.test(message)) return true;
    if (/Connection closed/i.test(message)) return true;
    if (/Connection terminated/i.test(message)) return true;

    return false;
}

// The render deadline may already have expired when cleanup starts.
async function closeWithTimeout(operation: Promise<void>, label: string) {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            operation,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out during cleanup`)), 3000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export async function snapshotCanvasArchiveDownloads(params: RenderFrame): Promise<Output> {
    const context = activity.Context.current();
    const signal = context.cancellationSignal;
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
    const duration = Math.max(1000, Math.min(params.timeout, MAX_RENDER_DURATION_MS));
    let stage = 'connect';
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
    const restart = async (reason: string) => {
        try {
            await BrowserManager.requestRestart(reason);
        } catch (err) {
            log('warn', 'BROWSER_RESTART_FAILED', String(err));
        }
    };
    const onCancel = () => {
        log('warn', 'TERMINATED', 'Temporal cancelled the capture. Requesting a browser restart.');
        interrupt(signal.reason);
        void restart('activity-cancelled');
    };
    signal.addEventListener('abort', onCancel, {once: true});
    if (signal.aborted) onCancel();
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

    let browser: Browser | undefined;
    let client: CDPSession | undefined;
    let page: Page | undefined;
    let staging: string | undefined;
    let releasing = false;
    let cleanupFailure: Error | undefined;
    async function cleanup(label: string, operation: () => Promise<void>) {
        try {
            await operation();
        } catch (err) {
            cleanupFailure ??= err instanceof Error ? err : new Error(String(err));
            log('warn', 'CLEANUP_FAILED', `${label}: ${String(err)}`);
        }
    }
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
    const onDisconnect = () => interrupt(new Error('Browser closed during render'));
    async function releaseBrowser(connection: Browser) {
        try {
            await connection.disconnect();
        } finally {
            await BrowserManager.markCaptureEnd();
        }
    }
    try {
        try {
            // A connection (and its capture count) can arrive after cancellation.
            const connection = await wait('connect', async () => {
                const connection = await BrowserManager.getConnectedBrowser();
                if (releasing) {
                    await releaseBrowser(connection);
                } else {
                    browser = connection;
                    browser.on('disconnected', onDisconnect);
                }
                return connection;
            });
            const ownedPage = await wait('newPage', async () => {
                const ownedPage = await connection.newPage();
                if (releasing) {
                    await closeWithTimeout(ownedPage.close(), 'page.close');
                } else {
                    page = ownedPage;
                    page.on('pageerror', onPageError);
                    page.on('error', onCrash);
                    page.on('close', onClose);
                }
                return ownedPage;
            });
            client = await wait('createCDPSession', () => connection.target().createCDPSession());
            const session = client;
            assertDirectoryWritable(params.outputRootPath);
            staging = fs.mkdtempSync(path.join(params.outputRootPath, '.capture-'));
            const downloadPath = path.join(staging, 'downloads');
            fs.mkdirSync(downloadPath);
            session.on('Browser.downloadWillBegin', onDownload);
            session.on('Browser.downloadProgress', onProgress);
            await wait('setDownloadBehavior', () =>
                session.send('Browser.setDownloadBehavior', {
                    behavior: 'allowAndName',
                    downloadPath,
                    eventsEnabled: true,
                }),
            );
            await wait('install render listener', () => ownedPage.evaluateOnNewDocument(listenForRenderStatus));
            ownedPage.on('console', message => log('info', 'CONSOLE', message.text()));
            await wait('setCacheEnabled', () => ownedPage.setCacheEnabled(false));
            await wait('setViewport', () => ownedPage.setViewport({width: params.width, height: params.height, deviceScaleFactor: 1}));
            await wait('goto', () => ownedPage.goto(url, {timeout: 0, waitUntil: 'domcontentloaded'}));

            // evaluate reads only the main frame and transfers the plain terminal payload.
            const status = await wait('render-complete wait', () => ownedPage.evaluate(() => window.owmoRenderStatus));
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
            session.off('Browser.downloadWillBegin', onDownload);

            const directory = staging;
            if (downloads.size) {
                const files = new Set<string>();
                for (const [guid, download] of downloads) {
                    const file = path.join(downloadPath, download.filename);
                    fs.renameSync(path.join(downloadPath, guid), file);
                    files.add(file);
                }
                await wait('createZipArchive', () => createZipArchive([...files], path.join(directory, 'archive.zip')));
            }
            const canvasData = await wait('capture canvas', () =>
                ownedPage.evaluate(() => {
                    const canvas = document.querySelector('canvas');
                    if (!canvas) throw new Error('Final render canvas is missing');
                    return canvas.toDataURL('image/png');
                }),
            );
            checkActive();
            fs.writeFileSync(path.join(directory, 'capture.png'), Buffer.from(canvasData.split(',')[1], 'base64'));
        } catch (err) {
            failure ??= err instanceof Error ? err : new Error(String(err));
            throw failure;
        } finally {
            releasing = true;
            if (client) {
                client.off('Browser.downloadWillBegin', onDownload);
                client.off('Browser.downloadProgress', onProgress);
            }
            if (page && !page.isClosed()) {
                page.off('close', onClose);
                const ownedPage = page;
                await cleanup('page.close', () => closeWithTimeout(ownedPage.close(), 'page.close'));
            }
            if (client) {
                const session = client;
                await cleanup('CDP detach', () => closeWithTimeout(session.detach(), 'CDP detach'));
            }
            if (browser) {
                browser.off('disconnected', onDisconnect);
                const connection = browser;
                await cleanup('browser disconnect', () => releaseBrowser(connection));
            }
        }
        if (cleanupFailure) throw cleanupFailure;
        checkActive();
        const archive = downloads.size ? basename + '.zip' : '';
        if (archive) fs.renameSync(path.join(staging!, 'archive.zip'), archive);
        const screenshot = basename + '.png';
        fs.renameSync(path.join(staging!, 'capture.png'), screenshot);

        const seconds = Math.floor((Date.now() - started) / 1000);
        const timeToRender = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
        const result = {timeToRender, screenshot, archive};
        log('info', 'COMPLETED', undefined, result);
        return result;
    } catch (err) {
        signal.throwIfAborted();
        const error = failure ?? err;
        if (cleanupFailure || shouldRestartBrowserAfterError(error)) {
            log('warn', 'BROWSER_RESTART', String(error));
            await restart('recoverable-browser-error');
        }
        signal.throwIfAborted();
        log(
            'error',
            error instanceof RendererCancelled ? 'RENDERER_CANCELLED' : 'ERROR',
            String(error),
            error instanceof Error ? {stack: error.stack} : undefined,
        );
        throw error;
    } finally {
        clearInterval(heartbeat);
        clearTimeout(deadline);
        clearTimeout(announcementTimer);
        signal.removeEventListener('abort', onCancel);
        if (staging) {
            try {
                fs.rmSync(staging, {recursive: true, force: true});
            } catch (err) {
                log('warn', 'CLEANUP_FAILED', `Could not remove ${staging}: ${String(err)}`);
            }
        }
    }
}
