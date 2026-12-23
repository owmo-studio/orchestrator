import * as Engine from '@owmo/engine';
import fs from 'fs';
import JSZip from 'jszip';
import path from 'path';
import seedrandom from 'seedrandom';
import timers from 'timers/promises';

export function isValidURL(url: string): boolean {
    const urlRegex = /^(http|https):\/\/[^ ]+$/;
    return urlRegex.test(url);
}

export function composeEngineConfigURL(url: string, engineConfig: Engine.Configuration): string {
    const urlObj = new URL(url);
    const urlSearchParams = new URLSearchParams(urlObj.search);
    const config = JSON.stringify(engineConfig);

    let finalConfig = config;
    const configExtras = urlSearchParams.get('config');

    if (configExtras) {
        const extrasObj = JSON.parse(configExtras);
        const configObj = JSON.parse(config);

        if (isPlainObject(extrasObj) && isPlainObject(configObj)) {
            const merged = {...extrasObj, ...configObj};
            finalConfig = JSON.stringify(merged);
        }
    }

    urlSearchParams.set('config', finalConfig);
    urlObj.search = urlSearchParams.toString();
    return urlObj.toString();
}

export function isPlainObject(obj: any): obj is Record<string, any> {
    return typeof obj === 'object' && obj !== null && !Array.isArray(obj);
}

export function makeHashStringUsingPRNG(prng: seedrandom.PRNG): string {
    const chars = '0123456789abcdef';
    let hash = '';
    for (let i = 64; i > 0; --i) hash += chars[Math.floor(prng() * chars.length)];
    return hash;
}

export function doesFileExist(filePath: string): boolean {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

export function doesDirectoryExist(dirPath: string): boolean {
    return fs.existsSync(dirPath) && fs.lstatSync(dirPath).isDirectory();
}

export function getDirectoryDateString(): string {
    const today = new Date();
    const year = today.getFullYear();
    const month = (today.getMonth() + 1).toString().padStart(2, '0');
    const day = today.getDate().toString().padStart(2, '0');
    return `${year}_${month}_${day}`;
}

export async function createZipArchive(filePaths: Array<string>, zipFilePath: string) {
    const zip = new JSZip();

    for (const filePath of filePaths) {
        const fileContent = fs.readFileSync(filePath);
        const fileName: string = filePath.split('/').pop() ?? 'error';
        zip.file(fileName, fileContent);
        fs.unlinkSync(filePath);
    }

    const content = await zip.generateAsync({type: 'nodebuffer'});

    fs.writeFileSync(zipFilePath, content);
}

export async function assertDirectoryWritable(dirPath: string): Promise<void> {
    const stats = await fs.promises.stat(dirPath).catch((err: NodeJS.ErrnoException) => {
        const reason = err.code === 'ENOENT' ? 'does not exist' : `can't be read (${err.message})`;
        throw new Error(`Output path unavailable: ${dirPath} ${reason}`, {cause: err});
    });
    if (!stats.isDirectory()) {
        throw new Error(`Output path unavailable: ${dirPath} is not a directory`);
    }

    const probePath = path.join(dirPath, `.orchestrator-write-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);

    try {
        await fs.promises.writeFile(probePath, 'ok');
        await fs.promises.unlink(probePath);
    } catch (err) {
        // The write error is the one to report.
        await fs.promises.rm(probePath, {force: true}).catch(() => {});
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Output path unavailable: ${dirPath} is not writable (${reason})`, {cause: err});
    }
}

export async function closeWithTimeout(operation: Promise<void>, label: string, timeoutMs = 3000) {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            operation,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out during cleanup`)), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export function delay(time: number) {
    return new Promise(resolve => setTimeout(resolve, time));
}

// Ends early when the signal aborts. Unlike a race with `delay`, it leaves no timer that keeps the process open.
export async function pause(time: number, signal: AbortSignal): Promise<void> {
    await timers.setTimeout(time, undefined, {signal}).catch(() => {});
}
