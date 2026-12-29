import path from 'path';
import {app, BrowserWindow, clipboard, ipcMain} from 'electron';
import {findTemporalAddress, getEnvironment, VERSION} from '../../../src/client';
import {API_METHODS, CHANGE_SERVER, CHANNEL, type Answer, type Api, type Connection} from '../shared/api';
import {getPreview, showInFinder} from './files';
import {change, getLatestImage, getStart, messageOf, previewSkip} from './jobs';
import {setAppMenu, showMenu} from './menus';
import {Server} from './server';
import {parseAddress, SettingsFile} from './settings';

let window: BrowserWindow | undefined;
let server: Server | undefined;

// From the repo, this follows the same .env and NODE_ENV as the terminal commands. An installed app is always for production.
if (app.isPackaged) process.env.NODE_ENV = 'production';
else loadEnvFile(path.join(app.getAppPath(), '..', '.env'));

function loadEnvFile(file: string) {
    try {
        process.loadEnvFile(file);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
}

// Test and production can be open side by side, but not the same one twice. The name also decides where the settings are.
app.setName(getEnvironment(process.env) === 'test' ? 'Render Manager Test' : 'Render Manager');
const settings = new SettingsFile(path.join(app.getPath('userData'), 'settings.json'));
const environment = getEnvironment(process.env);
const fixedAddress = app.isPackaged ? undefined : findTemporalAddress(process.env);

function useAddress(address: string | undefined) {
    if (address === server?.address) return;
    void server?.close().catch(() => {});
    server = address ? new Server(address) : undefined;
}

function describeConnection(): Connection {
    return {environment, address: server?.address ?? null, version: VERSION};
}

function getServer(): Server {
    if (!server) throw new Error('Choose a server first');
    return server;
}

const api: Api = {
    getConnection: async () => describeConnection(),
    setAddress: async text => {
        if (fixedAddress) throw new Error('The address comes from TEMPORAL_ADDRESS in .env');
        const address = parseAddress(text);
        settings.write({address});
        useAddress(address);
        return describeConnection();
    },
    listJobs: finished => getServer().listJobs(finished),
    listWorkers: () => getServer().listWorkers(),
    getJob: async jobId => (await getServer().open()).getJob(jobId),
    listTasks: async (jobId, filter) => (await getServer().open()).listTasks(jobId, filter),
    getStart: async jobId => getStart(await getServer().open(), jobId),
    getLatestImage: async (jobId, framesDone) => getLatestImage(await getServer().open(), jobId, framesDone),
    previewSkip: async tasks => previewSkip(await getServer().open(), tasks),
    change: async request => change(await getServer().open(), request),
    getPreview,
    showInFinder,
    copyText: async text => clipboard.writeText(text),
    showMenu: async items => showMenu(window!, items),
};

ipcMain.handle(CHANNEL, async (event, method: keyof Api, ...args: Array<unknown>): Promise<Answer> => {
    try {
        if (event.senderFrame !== window?.webContents.mainFrame || !API_METHODS.includes(method)) throw new Error('This request is not allowed');
        return {ok: true, value: await (api[method] as (...args: Array<unknown>) => Promise<unknown>)(...args)};
    } catch (err) {
        return {ok: false, message: messageOf(err)};
    }
});

async function openWindow() {
    window = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 1100,
        minHeight: 500,
        title: environment === 'test' ? 'Render Manager (test)' : 'Render Manager',
        backgroundColor: '#15171c',
        webPreferences: {preload: path.join(__dirname, '../preload/index.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true},
    });
    window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.on('page-title-updated', event => event.preventDefault());
    window.on('closed', () => (window = undefined));
    await window.loadFile(path.join(__dirname, '../renderer/index.html'));
}

function showWindow() {
    if (!window) return void openWindow();
    if (window.isMinimized()) window.restore();
    window.focus();
}

async function start() {
    await app.whenReady();
    useAddress(fixedAddress ?? settings.read().address);
    setAppMenu(fixedAddress ? undefined : () => window?.webContents.send(CHANGE_SERVER));
    app.on('activate', showWindow);
    await openWindow();
}

app.on('window-all-closed', () => app.quit());
app.on('second-instance', showWindow);
if (app.requestSingleInstanceLock()) void start();
else app.quit();
