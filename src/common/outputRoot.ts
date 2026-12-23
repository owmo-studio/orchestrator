import fs from 'fs';
import path from 'path';
import {getEnvironment} from './environment';
import {getDirectoryDateString} from './helpers';

// The folder that holds a folder for each project. Tests have no projects, and write to one folder in this repo.
export function getOutputRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (getEnvironment(env) === 'test') return path.resolve(__dirname, '../../out');
    return env.OUTPUT_ROOT_PATH || undefined;
}

// Turns what someone typed into a folder label: lowercase, with a dash for every space or underscore.
export function makeLabel(text: string): string {
    return text
        .toLowerCase()
        .replace(/[\s_-]+/g, '-')
        .replace(/^-|-$/g, '');
}

// The folder for a new job in its project's folder. A name that's taken gets a version at the end, such as `_v2`.
export function findFreeFolder(project: string, label: string, isTaken: (folder: string) => boolean): string {
    const first = path.join(project, `${getDirectoryDateString()}_${label}`);
    let folder = first;
    for (let version = 2; isTaken(folder); version++) folder = `${first}_v${version}`;
    return folder;
}

// The names of the project folders, leaving out hidden ones.
export function listProjects(outputRoot: string): Array<string> {
    const folders = fs.readdirSync(outputRoot, {withFileTypes: true}).filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
    return folders.map(({name}) => name).sort((a, b) => a.localeCompare(b));
}
