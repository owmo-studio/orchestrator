import * as activity from '@temporalio/activity';
import seedrandom from 'seedrandom';
import {makeHashStringUsingPRNG} from '../common/helpers';
import {logActivity} from '../common/logging';
import type {SeedFormat} from '../interfaces';

interface Params {
    uuid: string;
    count: number;
    offset?: number;
    seedFormat?: SeedFormat;
}

interface Output {
    hashes: Array<string>;
    seedFormat: SeedFormat;
}

export async function getArrayOfHashes(params: Params): Promise<Output> {
    const context = activity.Context.current();

    logActivity({
        context,
        type: 'info',
        label: 'getArrayOfHashes',
        status: 'INVOKED',
        data: params,
    });

    const offset = params.offset ?? 0;
    const prng = seedrandom(params.uuid);
    // Activity tasks scheduled before Engine 1.0 carry no format, including retries.
    const seedFormat = params.seedFormat ?? 'prefixed-hex';
    const hashes: Array<string> = [];

    // Advance the deterministic PRNG to the requested starting position.
    for (let i = 0; i < offset; i++) {
        makeHashStringUsingPRNG(prng);
    }

    const prefix = seedFormat === 'hex' ? '' : '0x';
    for (let i = 0; i < params.count; i++) {
        hashes.push(prefix + makeHashStringUsingPRNG(prng));
    }

    logActivity({
        context,
        type: 'info',
        label: 'getArrayOfHashes',
        status: 'COMPLETED',
        data: {count: hashes.length, offset},
    });

    return {hashes, seedFormat};
}
