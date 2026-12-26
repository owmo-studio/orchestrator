// Starts the real worker command against a temporary Temporal server.
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {VERSION} = require('../../src/common/version');
const {ensureQueue} = require('../../src/jobs/lookup');
const {Orchestrator} = require('../../src/jobs/orchestrator');
const {defineJob} = require('./jobs.cjs');

const START_TIMEOUT_MS = 60_000;

function workerLab(t, server) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-worker-server-test-')));
    const workers = [];
    t.after(() => {
        for (const worker of workers) if (worker.exitCode === null) worker.kill('SIGKILL');
        fs.rmSync(root, {recursive: true, force: true});
    });
    const scriptPath = path.join(root, 'script.sh');
    // It also ends once its folder is removed, so a test that stops its worker by force leaves nothing running.
    fs.writeFileSync(
        scriptPath,
        `cd "$EXEC_DIR"\necho $$ >> started\nuntil [ -f finish ] || [ ! -d "$EXEC_DIR" ]; do sleep 0.1; done\necho done >> finished\n`,
    );
    const read = name => (fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8').trim().split('\n') : []);

    async function startWorker(env = {}, nodeOptions = []) {
        const worker = spawn(process.execPath, [...nodeOptions, '--require', 'ts-node/register', 'src/workers/worker.ts', '--profile', 'Scripts'], {
            cwd: path.join(__dirname, '../..'),
            env: {...process.env, NODE_ENV: 'production', TEMPORAL_ADDRESS: server.address, TMPDIR: root, SCRIPT_TOOLS: 'bash', ...env},
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        workers.push(worker);
        let output = '';
        for (const stream of [worker.stdout, worker.stderr]) stream.setEncoding('utf8').on('data', data => (output += data));
        const exited = new Promise(resolve => worker.once('exit', (code, signal) => resolve({code, signal, at: Date.now()})));
        return {worker, exited, output: () => output};
    }
    const orchestrator = new Orchestrator(server.client);
    // One frame that never runs, because this worker takes only scripts.
    async function submit({name, priority = 'normal'} = {}) {
        const outputPath = name ? path.join(root, name) : root;
        const id = await orchestrator.submit(defineJob({...(name && {name}), priority, outputPath, scripts: {work: {pre: [{path: scriptPath}]}}}));
        return {id, cancel: () => orchestrator.cancel(id), view: () => orchestrator.getJob(id)};
    }
    // Leaves out the check that the folder can be reached, like a job whose drive went away after it was submitted.
    async function submitUnchecked(overrides) {
        const definition = defineJob(overrides);
        const id = `unchecked-${definition.name}`;
        await ensureQueue(server.client);
        await server.client.workflow.start('job', {
            workflowId: id,
            taskQueue: 'core',
            args: [{definition, version: VERSION}],
            memo: {version: VERSION, summary: {id, name: definition.name}},
        });
        return {id, cancel: () => orchestrator.cancel(id), view: () => orchestrator.getJob(id)};
    }
    return {orchestrator, root, read, scriptPath, startWorker, submit, submitUnchecked, finish: () => fs.writeFileSync(path.join(root, 'finish'), '')};
}

module.exports = {START_TIMEOUT_MS, workerLab};
