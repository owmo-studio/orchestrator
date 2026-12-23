import * as activity from '@temporalio/activity';
import {randomUUID} from 'crypto';
import {promises as fs} from 'fs';
import path from 'path';
import {callDrive} from '../common/drives';
import {assertDirectoryWritable} from '../common/helpers';
import {logActivity} from '../common/logging';
import type {JobFile, TaskResult} from '../jobs/types';
import {DriveWatch} from '../workers/driveWatch';
import {runTask} from '../workers/runningTasks';

interface Params {
    path: string;
    // Saved in the folder, so the job can be submitted again.
    jobFile?: JobFile;
}

// Creates one folder. Its parent must exist, because creating the folder of a missing drive would hide that drive.
export async function makeOutputDirectory(params: Params): Promise<TaskResult> {
    return runTask(`folder ${path.basename(params.path)}`, signal =>
        DriveWatch.current.guard(params.path, signal, async () => {
            const isNew = await callDrive(async () => {
                const isNew = await makeDirectory(params.path);
                if (params.jobFile) await saveJobFile(path.join(params.path, 'job.json'), params.jobFile);
                return isNew;
            });
            logActivity({
                context: activity.Context.current(),
                type: 'info',
                label: 'makeOutputDirectory',
                status: isNew ? 'COMPLETED' : 'ALREADY_EXISTS',
                message: params.path,
            });
        }),
    );
}

// Returns false if the folder was there already.
async function makeDirectory(directory: string): Promise<boolean> {
    try {
        // Not `recursive`, which would also create the parent.
        await fs.mkdir(directory);
        return true;
    } catch (err) {
        const {code} = err as NodeJS.ErrnoException;
        if (code !== 'EEXIST') {
            // Says more clearly what is wrong with the parent.
            await assertDirectoryWritable(path.dirname(directory));
            throw err;
        }
        await assertDirectoryWritable(directory);
        return false;
    }
}

async function saveJobFile(filePath: string, jobFile: JobFile): Promise<void> {
    const partialPath = `${filePath}.${randomUUID()}.tmp`;
    await fs.writeFile(partialPath, `${JSON.stringify(jobFile, null, 4)}\n`);
    await fs.rename(partialPath, filePath);
}
