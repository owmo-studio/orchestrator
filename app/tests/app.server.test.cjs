// Uses the built app like a person would, against a temporary Temporal server. "npm run check" builds it first.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {defineJob, frames, script} = require('../../tests/helpers/jobs.cjs');
const {makePng} = require('../../tests/helpers/png.cjs');
const {gate, openLab, startLabServer, waitFor} = require('../../tests/helpers/server.cjs');
const {openApp} = require('./helpers.cjs');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'render-manager-test-')));
let server;
let lab;
let ui;

const makeFolder = name => {
    const folder = path.join(root, name);
    fs.mkdirSync(folder, {recursive: true});
    return folder;
};
const submit = overrides => lab.orchestrator.submit(defineJob({outputPath: path.join(makeFolder('project'), overrides.name), ...overrides}));
const getJob = id => lab.orchestrator.getJob(id);
const isRow = name => ui.row(name).count();

before(async () => {
    server = await startLabServer([]);
    lab = await openLab(server, 'default', {workers: {'execute-general': 2, 'execute-dedicated': 0, script: 1}});
    ui = await openApp({address: server.address, userData: makeFolder('user')});
});
after(async () => {
    await ui?.app.close();
    await lab?.close();
    await server?.stop();
    fs.rmSync(root, {recursive: true, force: true});
});

// Leaves the queue empty for the next test, and checks that the window had no errors of its own.
async function finish(t, open) {
    t.after(async () => {
        open?.();
        for (const {id} of await lab.orchestrator.listJobs()) await lab.orchestrator.cancel(id);
        await waitFor(async () => (await lab.orchestrator.listJobs()).length === 0, 'an empty queue');
    });
}

test('shows a job down to its frames, and retries and skips what fails', async t => {
    const hold = gate();
    await finish(t, hold.open);
    let isBroken = true;
    lab.run = async (id, {outputRootPath, seed, frame}) => {
        if (id === 'a/2' && isBroken) throw new Error('The page did not load');
        if (id === 'a/3') throw new Error('The canvas is empty');
        if (id === 'a/5') await hold.opened;
        if (!frame) return;
        fs.mkdirSync(outputRootPath, {recursive: true});
        fs.writeFileSync(path.join(outputRootPath, `${seed}.${String(frame.index).padStart(4, '0')}.png`), makePng(640, 480));
    };
    const id = await submit({name: 'Study', sequence: frames(6), scripts: {sequence: {post: [script('encode')]}}});
    await ui.hasState('Study', 'Failing');
    await ui.open('Study');
    await ui.hasState('Sequence 1', 'Failing');
    await ui.open('Sequence 1');
    await ui.hasState('Frame 5', 'Running');
    await ui.hasState('Frame 3', 'Failing');
    await ui.hasState('encode.sh', 'Pending');
    // Its machine lost the drive for a while.
    lab.waitingFor = '/Volumes/drive';
    await ui.hasState('Frame 5', 'No drive');
    // No real worker runs here either, for the script that is left.
    await ui.hasState('Sequence 1', 'No worker, No drive');
    lab.waitingFor = null;
    await ui
        .row('Sequence 1')
        .getByText(/No drive/)
        .waitFor({state: 'detached'});

    // The image that was finished last.
    await ui.row('Study').click();
    await ui.page.getByRole('img', {name: 'The saved image'}).waitFor();

    // Two frames at once, with Command or Control.
    await ui.row('Frame 2').click();
    await ui.page.getByLabel('Details').getByText('The page did not load').waitFor();
    await ui.row('Frame 3').click({modifiers: ['ControlOrMeta']});
    assert.deepEqual(await ui.openMenu('Frame 3'), ['2 selected', 'Retry 2 failing frames', 'Skip 2 failing frames…']);
    isBroken = false;
    await ui.pick('Retry 2 failing frames');
    hold.open();
    await waitFor(async () => (await getJob(id)).frames.done === 5, 'five finished frames');
    await ui.hasState('Frame 3', 'Failing');

    await ui.row('Frame 3').click();
    await ui.openMenu('Frame 3');
    await ui.pick('Skip 1 failing frame…');
    const dialog = ui.page.getByRole('dialog');
    await dialog.getByText('and what needs them: post script encode.sh, sequence 1').waitFor();
    await dialog.getByRole('button', {name: 'Keep as is'}).click();
    assert.equal((await getJob(id)).failing.length, 1);
    await ui.openMenu('Frame 3');
    await ui.pick('Skip 1 failing frame…');
    await dialog.getByRole('button', {name: 'Skip', exact: true}).click();
    await waitFor(async () => (await getJob(id)).status === 'done', 'the job');

    // It leaves Active, and is under Closed.
    await ui.row('Study').waitFor({state: 'detached'});
    await ui.page.getByRole('button', {name: 'Closed'}).click();
    await ui.hasState('Study', 'Done');
    await ui.page.getByRole('columnheader', {name: 'Elapsed'}).waitFor();
    await ui
        .row('Study')
        .getByText(/^(\d+ m )?\d+ s$/)
        .waitFor();
    assert.deepEqual(await ui.openMenu('Study'), ['Study', 'Show in Finder', 'Copy path']);
    await ui.pick('Copy path');
    await waitFor(async () => (await ui.app.evaluate(({clipboard}) => clipboard.readText())).endsWith('project/Study'), 'the copied path');
    await ui.page.getByRole('button', {name: 'Active'}).click();
});

test('pauses, resumes, changes priority and cancels, and takes back work that was handed out', async t => {
    const hold = gate();
    await finish(t, hold.open);
    // Frames that are handed out together can start in any order.
    lab.run = () => hold.opened;
    lab.log.length = 0;
    const id = await submit({name: 'Long', seeds: ['b'], sequence: frames(30)});
    await ui.hasState('Long', 'Queued');
    await waitFor(async () => lab.log.length === 2, 'the first frames');
    await ui.openMenu('Long');
    await ui.pick('Pause job');
    await ui.hasState('Long', 'Paused');
    await waitFor(async () => (await getJob(id)).active.length === 2, 'work to be taken back');
    hold.open();
    await waitFor(async () => (await getJob(id)).frames.done === 2, 'the first frames');
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(lab.log.length, 2);

    await ui.openMenu('Long');
    await ui.pick('Priority', 'Urgent');
    await ui.row('Long').getByText('urgent').waitFor();
    const last = gate();
    lab.run = () => last.opened;
    await ui.openMenu('Long');
    await ui.pick('Resume job');
    await waitFor(async () => lab.log.length > 2, 'the next frame');

    await ui.openMenu('Long');
    await ui.pick('Cancel job…');
    await ui.page.getByRole('dialog').getByText('2 finished frames of 30').waitFor();
    await ui.page.getByRole('dialog').getByRole('button', {name: 'Cancel job'}).click();
    await waitFor(async () => (await getJob(id)).status === 'cancelled', 'the job');
    last.open();
    await ui.row('Long').waitFor({state: 'detached'});
});

test('works with the keyboard and with the search field, on several jobs', async t => {
    const hold = gate();
    await finish(t, hold.open);
    lab.run = () => hold.opened;
    const ids = [];
    for (const name of ['One', 'Two', 'Three']) ids.push(await submit({name}));
    await ui.row('Three').waitFor();
    await ui.row('One').click();
    await ui.page.getByRole('treegrid').press('Shift+ArrowDown');
    assert.equal(await ui.page.locator('[role=row][aria-selected=true]').count(), 2);
    assert.ok((await ui.openMenu('One')).includes('Pause 2 jobs'));
    await ui.pick('Pause 2 jobs');
    await waitFor(async () => (await lab.orchestrator.listJobs()).filter(({paused}) => paused).length === 2, 'two paused jobs');
    await ui.row('One').click();
    await ui.page.getByRole('treegrid').press('ArrowRight');
    await ui.row('Sequence 1').waitFor();
    await ui.page.getByRole('treegrid').press('ArrowLeft');
    await ui.row('Sequence 1').waitFor({state: 'detached'});

    const names = async () => (await ui.page.locator('[role=row][id][aria-level="1"]').allTextContents()).map(text => text.match(/One|Two|Three/)[0]);
    const heading = ui.page.getByRole('columnheader', {name: 'Job'});
    assert.equal(await ui.row('One').getByText('project', {exact: true}).count(), 1);
    await heading.getByRole('button').click();
    await waitFor(async () => (await names()).join() === 'One,Three,Two', 'jobs from A to Z');
    await heading.getByRole('button').click();
    await waitFor(async () => (await names()).join() === 'Two,Three,One', 'jobs from Z to A');
    assert.equal(await heading.getAttribute('aria-sort'), 'descending');
    await heading.getByRole('button').click();
    await waitFor(async () => (await heading.getAttribute('aria-sort')) === 'none', 'the usual order');

    await ui.page.getByRole('searchbox').fill('thr');
    await ui.row('One').waitFor({state: 'detached'});
    assert.equal(await isRow('Three'), 1);
    await ui.page.getByRole('searchbox').fill('');
    assert.equal(ids.length, 3);
});

test('filters the jobs, says that some are hidden, and never changes those', async t => {
    const hold = gate();
    await finish(t, hold.open);
    lab.run = () => hold.opened;
    const folder = name => path.join(makeFolder(name), 'job');
    await submit({name: 'Red', priority: 'urgent', outputPath: folder('coral')});
    const hidden = await submit({name: 'Green', outputPath: folder('moss')});
    await submit({name: 'Blue', priority: 'urgent', outputPath: folder('moss')});
    for (const name of ['Red', 'Green', 'Blue']) await ui.row(name).waitFor();
    // Selects everything before some of it is hidden.
    await ui.row('Red').click();
    await ui.page.getByRole('treegrid').press('Shift+ArrowDown');
    await ui.page.getByRole('treegrid').press('Shift+ArrowDown');
    assert.equal(await ui.page.locator('[role=row][aria-selected=true]').count(), 3);

    const filters = ui.page.getByRole('group', {name: 'Filters'});
    await filters.getByRole('button', {name: 'Priority'}).click();
    await filters.getByRole('checkbox', {name: 'Urgent'}).check();
    await ui.row('Green').waitFor({state: 'detached'});
    await ui.page.getByText('Showing 2 of 3 jobs').waitFor();
    assert.equal(await ui.page.locator('[role=row][aria-selected=true]').count(), 0);
    await ui.page.keyboard.press('Escape');

    await ui.row('Red').click();
    await ui.page.getByRole('treegrid').press('Shift+ArrowDown');
    assert.ok((await ui.openMenu('Red')).includes('Pause 2 jobs'));
    await ui.pick('Pause 2 jobs');
    await waitFor(async () => (await lab.orchestrator.listJobs()).filter(({paused}) => paused).length === 2, 'two paused jobs');
    assert.equal((await getJob(hidden)).paused, false);

    await filters.getByRole('button', {name: 'Project'}).click();
    await filters.getByRole('checkbox', {name: 'moss'}).check();
    await ui.row('Red').waitFor({state: 'detached'});
    assert.equal(await isRow('Blue'), 1);
    await ui.page.keyboard.press('Escape');
    await ui.page.getByRole('button', {name: 'Show all'}).click();
    for (const name of ['Red', 'Green', 'Blue']) await ui.row(name).waitFor();
    assert.equal(await ui.page.getByText(/^Showing/).count(), 0);
});

test('switching shows the last known state at once, even when the server is slow', async t => {
    const hold = gate();
    await finish(t, hold.open);
    lab.run = () => hold.opened;
    const old = await submit({name: 'Old'});
    await lab.orchestrator.cancel(old);
    await waitFor(async () => (await getJob(old)).status === 'cancelled', 'the cancelled job');
    await submit({name: 'Current'});
    // Opened after both jobs exist, so Closed is filled before anyone looks at it.
    const slow = await openApp({address: server.address, userData: makeFolder('slow-user')});
    t.after(() => slow.app.close());
    await slow.row('Current').waitFor();
    await slow.page.getByText('No workers are running, so').waitFor();
    await new Promise(resolve => setTimeout(resolve, 2000));

    // From now on, every answer takes far longer than a switch may.
    await slow.app.evaluate(({ipcMain}) => {
        const answer = ipcMain._invokeHandlers.get('render-manager');
        globalThis.asked = [];
        ipcMain.removeHandler('render-manager');
        ipcMain.handle('render-manager', async (event, method, ...args) => {
            globalThis.asked.push(args.length > 0 ? `${method} ${args[0]}` : method);
            await new Promise(resolve => setTimeout(resolve, 4000));
            return answer(event, method, ...args);
        });
    });
    const soon = {timeout: 1000};
    const {page} = slow;
    await slow.row('Current').click();
    await page.getByRole('button', {name: 'Closed'}).click();
    await slow.row('Old').waitFor(soon);
    assert.equal(await slow.row('Current').count(), 0);
    await page.getByRole('button', {name: 'Workers'}).click();
    await page.getByText('No workers are running. Start one').waitFor(soon);
    await page.getByRole('button', {name: 'Active'}).click();
    await slow.row('Current').waitFor(soon);
    assert.equal(await slow.row('Current').getAttribute('aria-selected'), 'true');

    // The switch asked for a new list, and a slow answer is waited for instead of asked for again.
    await new Promise(resolve => setTimeout(resolve, 6000));
    const asked = await slow.app.evaluate(() => globalThis.asked);
    assert.ok(asked.includes('listJobs true') && asked.includes('listJobs false'), asked.join());
    assert.ok(asked.filter(name => name === 'listWorkers').length <= 3, asked.join());
    assert.deepEqual(slow.problems, []);
});

test('splits a long sequence into chunks, and draws only the rows in view', async t => {
    await finish(t);
    lab.run = async id => {
        if (Number(id.split('/')[1]) % 2) throw new Error('odd');
    };
    await submit({name: 'Stripes', seeds: ['s'], sequence: frames(120)});
    await ui.open('Stripes');
    await ui.open('Sequence 1');
    // A long sequence is in chunks, which say how far they are before they are opened.
    await ui.hasState('Frames 1–100', 'Failing');
    await ui.row('Frames 101–120').waitFor();
    // Every second frame fails, and its strip shows each of them.
    await waitFor(async () => (await ui.row('Frames 1–100').locator('[data-state=failing]').count()) === 50, 'a strip with every frame');
    assert.equal(await ui.row('Frame 1').count(), 0);
    await ui.open('Frames 1–100');
    await ui.row('Frame 1').waitFor();
    await waitFor(async () => Number(await ui.page.getByRole('treegrid').getAttribute('aria-rowcount')) > 80, 'many rows');
    assert.ok((await ui.page.locator('[role=row][id]').count()) < 60);
    await ui.page.getByRole('treegrid').evaluate(element => (element.scrollTop = element.scrollHeight));
    await ui.row('Frame 1').waitFor({state: 'detached'});
});

test('the window had no errors of its own', () => assert.deepEqual(ui.problems, []));
