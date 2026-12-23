const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-jobs-test-')));
process.once('exit', () => fs.rmSync(root, {recursive: true, force: true}));

// The folder jobs write to by default. It doesn't exist yet.
const OUTPUT_PATH = path.join(root, 'job');

// An empty script file that jobs can refer to.
function script(name) {
    const scriptPath = path.join(root, `${name}.sh`);
    fs.writeFileSync(scriptPath, '');
    return {path: scriptPath};
}

// What a worker shows about a task that is run on its own.
const ORIGIN = {jobId: 'job', jobName: 'test', taskId: 's1-f1', run: 1};

const frames = (count, first = 1) => ({frames: `${first}-${first + count - 1}`, fps: 24, padding: 4, perSeedDirectory: false});

// A job definition with everything filled in. Override what a test is about.
function defineJob(overrides = {}) {
    return {
        name: 'test',
        priority: 'normal',
        tag: 'general',
        outputPath: OUTPUT_PATH,
        seeds: ['a'],
        sequence: frames(3),
        width: 640,
        height: 480,
        renderer: {type: 'browser', url: 'https://art.test', devicePixelRatio: 1},
        ...overrides,
    };
}

module.exports = {defineJob, frames, ORIGIN, OUTPUT_PATH, script};
