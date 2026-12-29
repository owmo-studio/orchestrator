import {promises as fs} from 'fs';
import path from 'path';
import {callDrive, requireDrive} from '../common/drives';
import {assertDirectoryWritable} from '../common/helpers';

// Deletes the files that a job brought along. A machine that can't see their folder fails instead, so another one can try.
export async function removePayload(payloadPath: string): Promise<void> {
    await requireDrive(payloadPath);
    await callDrive(async () => {
        await assertDirectoryWritable(path.dirname(payloadPath));
        await fs.rm(payloadPath, {force: true});
    });
}
