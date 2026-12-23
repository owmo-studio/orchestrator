import {TEST_TEMPORAL_ADDRESS} from '../constants';
import {getEnvironment} from './environment';

// This machine isn't set up for production yet. The message says what to do.
export class MissingSettingError extends Error {}

export function findTemporalAddress(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return getEnvironment(env) === 'test' ? TEST_TEMPORAL_ADDRESS : env.TEMPORAL_ADDRESS || undefined;
}

export function getTemporalAddress(env: NodeJS.ProcessEnv = process.env): string {
    const address = findTemporalAddress(env);
    if (address) return address;
    throw new MissingSettingError(
        'Set TEMPORAL_ADDRESS in .env to the production server, such as localhost:7233. To test instead, use the command that ends in ":test"',
    );
}
