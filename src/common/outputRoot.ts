import path from 'path';
import {getEnvironment} from './environment';

// Where a machine's output goes unless a job says otherwise. Production has no default, because its drive differs per setup.
export function getOutputRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (getEnvironment(env) === 'test') return path.resolve(__dirname, '../../out');
    return env.OUTPUT_ROOT_PATH || undefined;
}
