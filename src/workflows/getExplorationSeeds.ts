import {proxyActivities, workflowInfo} from '@temporalio/workflow';
import type * as activities from '../activities';
import type {SeedFormat} from '../interfaces';

const {getArrayOfHashes} = proxyActivities<typeof activities>({
    startToCloseTimeout: '1 minute',
});

export async function getExplorationSeeds(params: {uuid: string; seedOffset?: number; seedFormat?: SeedFormat}, count: number) {
    // A continuation from an older worker carries no format. Fresh jobs may also start at an offset.
    const seedFormat = params.seedFormat ?? (workflowInfo().continuedFromExecutionRunId ? 'prefixed-hex' : 'hex');
    const batch = await getArrayOfHashes({uuid: params.uuid, offset: params.seedOffset ?? 0, count, seedFormat});
    // An activity result recorded by an older worker contains only hashes.
    return {hashes: batch.hashes, seedFormat: batch.seedFormat ?? 'prefixed-hex'};
}
