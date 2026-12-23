const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const {test} = require('node:test');

test('submit says when it cannot reach the server, and exits as failed', () => {
    const {status, stderr} = spawnSync(process.execPath, ['--require', 'ts-node/register', 'src/clients/submit.cli.ts'], {
        cwd: path.join(__dirname, '..'),
        env: {...process.env, NODE_ENV: 'production', TEMPORAL_ADDRESS: 'localhost:1'},
        encoding: 'utf8',
        timeout: 60000,
    });
    assert.equal(status, 1);
    assert.match(stderr, /Could not reach the Temporal server at localhost:1/);
});
