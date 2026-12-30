const assert = require('node:assert/strict');
const {test} = require('node:test');
const {buildMenu, describeSelection} = require('../src/window/actions');
const {buildRows, describeJobs} = require('../src/window/tree');
const {counts, makeDetails, makeJob, makeTask, makeView, NOW} = require('./data.cjs');

const failing = [2, 3].map(frame => makeTask({frame, state: 'failing', error: 'broken'}));
const done = makeTask({frame: 1, state: 'done', outputPath: '/drive/project/study/1.png'});
const job = makeJob({status: 'needs-attention', failingTasks: 2, frames: counts({total: 3, failing: 2, done: 1})});
const second = makeJob({id: 'j2', name: 'Other', status: 'paused', paused: true});
const finished = makeJob({id: 'j3', name: 'Old', status: 'done', finishedAt: NOW.toISOString()});
const jobs = [job, second, finished];
const tasks = [done, ...failing];
const definition = {seeds: ['a'], sequence: {frames: '1-3', perSeedDirectory: false}};
const setup = makeTask({id: 'setup', kind: 'setup', sequence: null, state: 'done'});
const lists = {job: {view: makeView(definition, null, [setup])}, 1: {view: makeView(definition, 1, tasks)}};
const data = {j1: {details: makeDetails(job, {failing, definition}), lists}};
const rows = buildRows(describeJobs({jobs, data, workers: [], now: NOW}), {data, workers: [], open: new Set(['j1', 'j1/1']), now: NOW});
const select = (...names) =>
    describeSelection(
        names.map(name => rows.find(row => row.name === name)),
        jobs,
        data,
    );
const labels = selection =>
    buildMenu(selection)
        .slice(1)
        .filter(({type}) => type !== 'separator')
        .map(({label}) => label);

test('a menu only lists what the row can do', () => {
    assert.deepEqual(labels(select('Study')), [
        'Retry 2 failing frames',
        'Skip 2 failing frames…',
        'Pause job',
        'Priority',
        'Show in Finder',
        'Copy path',
        'Cancel job…',
    ]);
    assert.deepEqual(labels(select('Other')), ['Resume job', 'Priority', 'Show in Finder', 'Copy path', 'Cancel job…']);
    assert.deepEqual(labels(select('Old')), ['Show in Finder', 'Copy path']);
    assert.deepEqual(labels(select('Frame 1')), ['Show in Finder', 'Copy path']);
    assert.deepEqual(labels(select('Frame 2')), ['Retry 1 failing frame', 'Skip 1 failing frame…']);
    assert.deepEqual(labels(select('Frame 1', 'Old')), ['Nothing to do here']);
});

test('a menu for several jobs says how many it changes', () => {
    assert.deepEqual(labels(select('Study', 'Other', 'Old')), [
        'Retry 2 failing frames',
        'Skip 2 failing frames…',
        'Pause job',
        'Resume job',
        'Priority',
        'Cancel 2 jobs…',
    ]);
});

test('a job and rows inside it count once', () => {
    assert.deepEqual(select('Study', 'Sequence 1', 'Frame 2').failing, [{jobId: 'j1', taskIds: null}]);
    const {failing: chosen, failingCount} = select('Sequence 1', 'Frame 2');
    assert.deepEqual(chosen, [{jobId: 'j1', taskIds: ['s1-f2', 's1-f3']}]);
    assert.equal(failingCount, 2);
});

test('the menu names what it is for, and checks the current priority', () => {
    const menu = buildMenu(select('Frame 2'));
    assert.deepEqual(menu[0], {type: 'text', label: 'Study: Sequence 1, Frame 2'});
    const {items} = buildMenu(select('Study')).find(({type}) => type === 'submenu');
    assert.deepEqual(
        items.filter(({checked}) => checked).map(({id}) => id),
        ['priority:normal'],
    );
});
