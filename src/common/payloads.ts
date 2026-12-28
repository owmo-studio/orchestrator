// Where a job keeps the files that its workers host. It's outside the job's own folder, so that scripts can't change or
// delete it, and hidden, so that it isn't listed as a project. Workflows use this too, so it can't use Node's own modules.
const PAYLOADS_FOLDER = '.payloads';

export function getPayloadPath(outputPath: string, jobId: string): string {
    return `${outputPath.slice(0, outputPath.lastIndexOf('/'))}/${PAYLOADS_FOLDER}/${jobId}.zip`;
}
