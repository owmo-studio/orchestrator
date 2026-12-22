import * as activity from '@temporalio/activity';
import fs from 'fs';
import path from 'path';
import {assertDirectoryWritable} from '../common/helpers';
import {logActivity} from '../common/logging';
import type {TaskResult} from '../jobs/types';
import {runTask} from '../workers/runningTasks';

// Creates one folder. Its parent must exist, because creating the folder of a missing drive would hide that drive.
export async function makeOutputDirectory(params: {path: string}): Promise<TaskResult> {
    return runTask(`folder ${path.basename(params.path)}`, async () => {
        const context = activity.Context.current();
        assertDirectoryWritable(path.dirname(params.path));
        try {
            fs.mkdirSync(params.path);
            logActivity({context, type: 'info', label: 'makeOutputDirectory', status: 'COMPLETED', data: params});
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
            assertDirectoryWritable(params.path);
            logActivity({context, type: 'info', label: 'makeOutputDirectory', status: 'ALREADY_EXISTS', data: params});
        }
    });
}
