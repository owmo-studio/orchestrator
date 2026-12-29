// The built app next to the real worker command, and what it shows when workers or the server are gone.
const assert = require('node:assert/strict');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {startServer, waitFor} = require('../../tests/helpers/server.cjs');
const {START_TIMEOUT_MS, workerLab} = require('../../tests/helpers/worker.cjs');
const {openApp} = require('./helpers.cjs');

let server;
let isStopped = false;
const stop = async () => {
    if (!isStopped) await server?.teardown();
    isStopped = true;
};
before(async () => {
    server = await startServer();
});
after(stop);

test('shows a real worker, and what it is doing', async t => {
    const own = workerLab(t, server);
    const {worker, exited, output} = await own.startWorker();
    await own.submit();
    await waitFor(
        async () => own.read('started').length === 1,
        'the script',
        START_TIMEOUT_MS,
        async () => output(),
    );
    const {app, page, hasState, problems} = await openApp({address: server.address, userData: path.join(own.root, 'user')});
    t.after(() => app.close());
    await hasState('test', 'Running');
    // It only runs scripts, so nothing will execute the frames.
    await hasState('test', 'No worker');
    await page.getByText('1 worker running, 1 busy').waitFor();
    await page.getByRole('button', {name: 'Workers'}).click();
    const table = page.getByRole('table', {name: 'Workers'});
    await table.getByText('Ready', {exact: true}).waitFor();
    await table.getByTitle(/ › test › (.* › )?script\.sh$/).waitFor();
    // This worker runs up to four scripts, and executes nothing.
    await table.getByRole('cell', {name: '–', exact: true}).waitFor();
    await table.getByRole('cell', {name: '4', exact: true}).waitFor();
    own.finish();
    await table.getByText('Nothing', {exact: true}).waitFor();
    worker.kill('SIGINT');
    await exited;
    await page.getByText('No workers are running. Start one').waitFor();
    assert.deepEqual(problems, []);
});

// Stops the server, so this test is last.
test('keeps the jobs in view when no worker or server answers', async t => {
    const own = workerLab(t, server);
    await own.submit({name: 'waiting-job'});
    const {app, page, hasState, openMenu, pick, row} = await openApp({address: server.address, userData: path.join(own.root, 'user')});
    t.after(() => app.close());
    await hasState('waiting-job', 'Waiting');
    await hasState('waiting-job', 'No worker');
    await page.getByText('No workers are running, so jobs wait and can’t be changed').waitFor();
    await openMenu('waiting-job');
    await pick('Pause job');
    await page.getByRole('alert').getByText('waiting-job:').waitFor();
    await stop();
    await page.getByText(/Could not reach the Temporal server/).waitFor();
    assert.equal(await row('waiting-job').count(), 1);
});
