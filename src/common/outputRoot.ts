import fs from 'fs';
import path from 'path';
import {getEnvironment} from './environment';

// The folder that holds a folder for each project. Tests have no projects, and write to one folder in this repo.
export function getOutputRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (getEnvironment(env) === 'test') return path.resolve(__dirname, '../../out');
    return env.OUTPUT_ROOT_PATH || undefined;
}

// The names of the project folders, leaving out hidden ones.
export function listProjects(outputRoot: string): Array<string> {
    const folders = fs.readdirSync(outputRoot, {withFileTypes: true}).filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
    return folders.map(({name}) => name).sort((a, b) => a.localeCompare(b));
}
