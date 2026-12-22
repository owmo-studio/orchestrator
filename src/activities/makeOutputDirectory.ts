import * as activity from '@temporalio/activity';
import fs from 'fs';
import path from 'path';
import {assertDirectoryWritable} from '../common/helpers';
import {logActivity} from '../common/logging';
import type {JobFile, TaskResult} from '../jobs/types';
import {runTask} from '../workers/runningTasks';

interface Params {
    path: string;
    // Saved in the folder, so the job can be submitted again.
    jobFile?: JobFile;
}

// Creates one folder. Its parent must exist, because creating the folder of a missing drive would hide that drive.
export async function makeOutputDirectory(params: Params): Promise<TaskResult> {
    return runTask(`folder ${path.basename(params.path)}`, async () => {
        const isNew = makeDirectory(params.path);
        if (params.jobFile) saveJobFile(path.join(params.path, 'job.json'), params.jobFile);
        logActivity({
            context: activity.Context.current(),
            type: 'info',
            label: 'makeOutputDirectory',
            status: isNew ? 'COMPLETED' : 'ALREADY_EXISTS',
            message: params.path,
        });
    });
}

// Returns false if the folder was there already.
function makeDirectory(directory: string): boolean {
    try {
        // Not `recursive`, which would also create the parent.
        fs.mkdirSync(directory);
        return true;
    } catch (err) {
        const {code} = err as NodeJS.ErrnoException;
        if (code !== 'EEXIST') {
            // Says more clearly what is wrong with the parent.
            assertDirectoryWritable(path.dirname(directory));
            throw err;
        }
        assertDirectoryWritable(directory);
        return false;
    }
}

function saveJobFile(filePath: string, jobFile: JobFile): void {
    const partialPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(partialPath, `${JSON.stringify(jobFile, null, 4)}\n`);
    fs.renameSync(partialPath, filePath);
}
