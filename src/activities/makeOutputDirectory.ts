import {randomUUID} from 'crypto';
import {promises as fs} from 'fs';
import path from 'path';
import {callDrive} from '../common/drives';
import {assertDirectoryWritable} from '../common/helpers';
import type {TaskOrigin} from '../interfaces';
import type {JobFile, TaskResult} from '../jobs/types';
import {DriveWatch} from '../workers/driveWatch';
import {runTask} from '../workers/runningTasks';

interface Params {
    path: string;
    // Saved in the folder, so the job can be submitted again.
    jobFile?: JobFile;
}

// Creates one folder. Its parent must exist, because creating the folder of a missing drive would hide that drive.
export async function makeOutputDirectory(params: Params, origin: TaskOrigin): Promise<TaskResult> {
    return runTask({...origin, label: `folder ${path.basename(params.path)}`, isMinor: true}, signal =>
        DriveWatch.current.guard(params.path, signal, () =>
            callDrive(async () => {
                await makeDirectory(params.path);
                if (params.jobFile) await saveJobFile(path.join(params.path, 'job.json'), params.jobFile);
            }),
        ),
    );
}

// A folder that's there already is fine.
async function makeDirectory(directory: string): Promise<void> {
    try {
        // Not `recursive`, which would also create the parent.
        await fs.mkdir(directory);
    } catch (err) {
        const {code} = err as NodeJS.ErrnoException;
        if (code !== 'EEXIST') {
            // Says more clearly what is wrong with the parent.
            await assertDirectoryWritable(path.dirname(directory));
            throw err;
        }
        await assertDirectoryWritable(directory);
    }
}

async function saveJobFile(filePath: string, jobFile: JobFile): Promise<void> {
    const partialPath = `${filePath}.${randomUUID()}.tmp`;
    await fs.writeFile(partialPath, `${JSON.stringify(jobFile, null, 4)}\n`);
    await fs.rename(partialPath, filePath);
}
