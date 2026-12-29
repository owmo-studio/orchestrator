import fs from 'fs';
import {nativeImage, shell} from 'electron';

const PREVIEW_WIDTH = 640;
// A network drive that is gone can leave a question open for minutes.
const DRIVE_TIMEOUT_MS = 5000;

export async function getPreview(filePath: string): Promise<string | null> {
    const data = await answerInTime(fs.promises.readFile(filePath)).catch(() => undefined);
    if (!data) return null;
    const image = nativeImage.createFromBuffer(data);
    if (image.isEmpty()) return null;
    const {width} = image.getSize();
    return (width > PREVIEW_WIDTH ? image.resize({width: PREVIEW_WIDTH}) : image).toDataURL();
}

export async function showInFinder(target: string): Promise<void> {
    const stats = await answerInTime(fs.promises.stat(target)).catch(() => undefined);
    if (!stats) throw new Error(`This Mac can't find ${target}. The drive may be disconnected, or nothing has been saved there yet`);
    shell.showItemInFolder(target);
}

async function answerInTime<T>(operation: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('The drive did not answer')), DRIVE_TIMEOUT_MS);
    });
    return Promise.race([operation, late]).finally(() => clearTimeout(timer));
}
