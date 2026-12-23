const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {after, test} = require('node:test');

const {defineJob} = require('./helpers/jobs.cjs');

function submit(args, env) {
    return spawnSync(process.execPath, ['--require', 'ts-node/register', 'src/clients/submit.cli.ts', ...args], {
        cwd: path.join(__dirname, '..'),
        env: {...process.env, NODE_ENV: 'production', ...env},
        encoding: 'utf8',
        timeout: 60000,
    });
}

test('submit says when it cannot reach the server, and exits as failed', () => {
    const {status, stderr} = submit([], {TEMPORAL_ADDRESS: 'localhost:1'});
    assert.equal(status, 1);
    assert.match(stderr, /Could not reach the Temporal server at localhost:1/);
});

test('submit says what to do on a machine that is not set up for production', () => {
    const {status, stderr} = submit([], {TEMPORAL_ADDRESS: ''});
    assert.equal(status, 1);
    assert.match(stderr, /^Set TEMPORAL_ADDRESS in \.env [^\n]+ use the command that ends in ":test"\n$/);
});

test('submit lists every mistake in a job file before it connects', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-submit-test-'));
    after(() => fs.rmSync(root, {recursive: true, force: true}));
    const file = path.join(root, 'job.json');
    fs.writeFileSync(file, JSON.stringify({format: 2, ...defineJob({width: 0}), poolSize: 20}));
    const {status, stdout, stderr} = submit(['--file', file, '--yes'], {TEMPORAL_ADDRESS: 'localhost:1'});
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(
        stderr,
        `This job can't be submitted:
  - "width" must be a whole number, 1 or more
  - "poolSize" is not a job setting. The pool size and the waits after a failure are the same for every job
`,
    );
});
