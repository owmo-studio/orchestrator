import {TEST_TEMPORAL_ADDRESS} from '../constants';

// Only the production commands may reach the production server.
export function getTemporalAddress(env: NodeJS.ProcessEnv = process.env): string {
    if (env.NODE_ENV !== 'production') return TEST_TEMPORAL_ADDRESS;
    if (!env.TEMPORAL_ADDRESS) throw new Error('Set TEMPORAL_ADDRESS in .env to the production server, such as localhost:7233');
    return env.TEMPORAL_ADDRESS;
}
