const {spawnSync} = require('node:child_process');
const {TestWorkflowEnvironment} = require('@temporalio/testing');
const {Runtime} = require('@temporalio/worker');

// A temporary Temporal server on a free port. It never uses a server that is already running.
async function startServer({extraArgs = []} = {}) {
    Runtime.install({logger: {log() {}, trace() {}, debug() {}, info() {}, warn() {}, error() {}}});
    const installed = spawnSync('which', ['temporal'], {encoding: 'utf8'}).stdout.trim();
    return TestWorkflowEnvironment.createLocal({
        server: {executable: installed ? {type: 'existing-path', path: installed} : {type: 'cached-download'}, extraArgs},
    });
}

module.exports = {startServer};
