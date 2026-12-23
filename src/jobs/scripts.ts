import fs from 'fs';
import path from 'path';
import {MAX_SCRIPTS_SIZE} from '../constants';
import type {Script, ScriptConfig} from '../interfaces';
import {Settings} from './settings';

// Where a scripts folder keeps its sets.
const SETS_FOLDER = 'configurations';
// How a script finds files next to it. Those stay behind when the script is packed.
const USES_OWN_FOLDER = /BASH_SOURCE|dirname\s+"?\$\{?0\b/;

// A file that lists scripts to run before and after, for a job to use.
export interface ScriptSet {
    file: string;
    name: string;
    description: string;
    // What to fix before a job can use it.
    problems: Array<string>;
    scripts: ScriptConfig;
}

// Every set in a scripts folder, by name.
export function listScriptSets(scriptsPath: string): Array<ScriptSet> {
    const folder = path.join(path.resolve(scriptsPath), SETS_FOLDER);
    const files = fs.readdirSync(folder).filter(name => path.extname(name) === '.json');
    return files.map(name => readScriptSet(path.join(folder, name))).sort((a, b) => a.name.localeCompare(b.name));
}

export function readScriptSet(filePath: string): ScriptSet {
    const file = path.resolve(filePath);
    const problems: Array<string> = [];
    let data: unknown;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (err) {
        return {file, name: path.basename(file), description: '', problems: [`Could not read this file: ${(err as Error).message}`], scripts: {}};
    }
    const scripts = packScripts(readScripts(new Settings(data, 'scripts', problems), path.dirname(file)), problems);
    return {file, name: scripts.name || path.basename(file), description: scripts.description ?? '', problems, scripts};
}

// Checks the form of the scripts in a set or a job. Their paths can start from `folder`.
export function readScripts(settings: Settings, folder?: string): ScriptConfig {
    const scripts: ScriptConfig = {};
    for (const key of ['name', 'description'] as const) if (settings.has(key)) scripts[key] = settings.text(key);
    const files = settings.has('files') ? settings.texts('files') : {};

    function readScript(data: unknown, name: string): Script {
        const script = new Settings(data, name, settings.problems);
        let scriptPath = script.text('path');
        if (scriptPath && !Object.hasOwn(files, scriptPath)) {
            if (folder) scriptPath = path.resolve(folder, scriptPath);
            if (!path.isAbsolute(scriptPath) || path.extname(scriptPath) !== '.sh') {
                settings.problems.push(`"${name}.path" must be the ${folder ? '' : 'full '}path of a .sh file`);
                scriptPath = '';
            }
        }
        const args = script.has('args') ? (script.list('args') as Array<string>) : undefined;
        if (args?.some(arg => typeof arg !== 'string')) settings.problems.push(`"${name}.args" must be a list of texts, such as ["mp4", "20"]`);
        script.rejectOthers();
        return {path: scriptPath, ...(args && {args})};
    }

    for (const event of ['work', 'sequence', 'frame'] as const) {
        if (!settings.has(event)) continue;
        const phases = settings.group(event);
        scripts[event] = {};
        for (const when of ['pre', 'post'] as const) {
            if (phases.has(when)) scripts[event][when] = phases.list(when).map((script, i) => readScript(script, `${phases.name}.${when}[${i}]`));
        }
        phases.rejectOthers();
    }
    settings.rejectOthers();
    return {...scripts, files};
}

// Puts the text of every script in `files` under its file name, and points its path there. Text that is there already is kept.
export function packScripts(scripts: ScriptConfig, problems: Array<string>): ScriptConfig {
    const files: Record<string, string> = {};
    const packed = new Set<string>();

    function pack(script: Script): Script {
        const name = path.basename(script.path);
        if (script.path && !packed.has(script.path)) {
            packed.add(script.path);
            const text = scripts.files?.[script.path] ?? readText(script.path, problems);
            if (text !== undefined && (files[name] ?? text) !== text) problems.push(`Two different scripts are called ${name}. Give one of them another name`);
            if (text !== undefined) files[name] = text;
        }
        return {...script, path: name};
    }

    const result = {...scripts};
    for (const event of ['work', 'sequence', 'frame'] as const) {
        const {pre, post} = scripts[event] ?? {};
        if (scripts[event]) result[event] = {...(pre && {pre: pre.map(pack)}), ...(post && {post: post.map(pack)})};
    }
    for (const [name, text] of Object.entries(files)) {
        if (USES_OWN_FOLDER.test(text))
            problems.push(`${name} uses files from its own folder, but only the script itself goes with the job. Put everything in one file`);
    }
    const size = Object.values(files).reduce((total, text) => total + Buffer.byteLength(text), 0);
    if (size > MAX_SCRIPTS_SIZE) problems.push(`The scripts of a job can be up to ${MAX_SCRIPTS_SIZE / 1000} KB together, not ${Math.ceil(size / 1000)} KB`);
    return {...result, files};
}

function readText(scriptPath: string, problems: Array<string>): string | undefined {
    try {
        return fs.readFileSync(scriptPath, 'utf-8');
    } catch (err) {
        const {code, message} = err as NodeJS.ErrnoException;
        problems.push(code === 'ENOENT' || code === 'EISDIR' ? `This script doesn't exist: ${scriptPath}` : `This script can't be read: ${message}`);
        return undefined;
    }
}
