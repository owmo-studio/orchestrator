import fs from 'fs';
import path from 'path';
import type {Client} from '@temporalio/client';
import {Chrome} from '../capture/chrome';
import {callDrive, DriveNotAnswering, getDrive, isMounted} from '../common/drives';
import {assertDirectoryWritable} from '../common/helpers';
import {VERSION} from '../common/version';
import {findJobsFromOtherVersions} from '../jobs/lookup';
import {listWorkers} from '../jobs/workers';

const DEFAULT_SCRIPT_TOOLS = 'ffmpeg';
const SOFTWARE_RENDERERS = /swiftshader|llvmpipe|softpipe|software|basic render/i;

// Each check returns what is wrong, in words that say what to do about it.

export async function checkOutputRoot(outputRoot: string | undefined): Promise<Array<string>> {
    if (!outputRoot) return ['Set OUTPUT_ROOT_PATH in .env to the folder that jobs are written to, such as /Volumes/Renders'];
    const drive = getDrive(outputRoot);
    if (drive && !(await isMounted(drive))) return [`The output drive ${drive} is not connected`];
    try {
        await callDrive(() => assertDirectoryWritable(outputRoot));
        return [];
    } catch (err) {
        return [err instanceof DriveNotAnswering ? `The output drive ${drive ?? outputRoot} doesn't answer` : describe(err)];
    }
}

// The renderer Chrome draws with, or undefined if it can't draw with WebGL at all.
export async function readChromeRenderer(): Promise<string | undefined> {
    const chrome = new Chrome();
    try {
        const browser = await chrome.launch();
        const page = await browser.newPage();
        return await page.evaluate(() => {
            const gl = document.createElement('canvas').getContext('webgl2');
            if (!gl) return undefined;
            const info = gl.getExtension('WEBGL_debug_renderer_info');
            return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
        });
    } finally {
        await chrome.close();
    }
}

export async function checkChrome(readRenderer = readChromeRenderer): Promise<Array<string>> {
    try {
        const renderer = await readRenderer();
        if (!renderer) return ["Chrome can't use the GPU, because WebGL isn't available"];
        if (SOFTWARE_RENDERERS.test(renderer)) return [`Chrome isn't using the GPU. It renders in software, with ${renderer}`];
        return [];
    } catch (err) {
        return [`Chrome doesn't open: ${describe(err).replace(/\s+/g, ' ').slice(0, 300)}`];
    }
}

export function checkScriptTools(tools = process.env.SCRIPT_TOOLS ?? DEFAULT_SCRIPT_TOOLS, searchPath = process.env.PATH ?? ''): Array<string> {
    const folders = searchPath.split(path.delimiter).filter(Boolean);
    return tools
        .split(',')
        .map(tool => tool.trim())
        .filter(tool => tool && !folders.some(folder => isExecutable(path.join(folder, tool))))
        .map(tool => `${tool} isn't installed, and scripts need it. The tools to look for are in SCRIPT_TOOLS in .env`);
}

export async function checkVersions(client: Client): Promise<Array<string>> {
    const problems: Array<string> = [];
    const others = (await listWorkers(client)).filter(({state, version}) => state !== 'lost-contact' && version !== VERSION);
    for (const version of new Set(others.map(worker => worker.version))) {
        const machines = [...new Set(others.filter(worker => worker.version === version).map(({machine}) => machine))].join(', ');
        problems.push(`This is Orchestrator ${VERSION}, and the workers on ${machines} use ${version}. Use ${version} here, or stop those workers first`);
    }
    const jobs = await findJobsFromOtherVersions(client);
    if (jobs.length > 0) {
        const list = jobs.map(({id, name, version}) => `    ${name} (${id}), from ${version}`).join('\n');
        problems.push(
            `This is Orchestrator ${VERSION}, and these jobs from another version are still open. Finish or cancel them with that version first:\n${list}`,
        );
    }
    return problems;
}

function isExecutable(filePath: string): boolean {
    try {
        fs.accessSync(filePath, fs.constants.X_OK);
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function describe(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
