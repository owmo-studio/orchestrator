const assert = require('node:assert/strict');
const {test} = require('node:test');
const {buildRows, describeJobs} = require('../src/window/tree');
const {counts, makeDetails, makeJob, makeTask, makeView, makeWorker, NOW} = require('./data.cjs');

const job = makeJob({frames: counts({total: 2, waiting: 1, done: 1})});
const script = (id, overrides) => makeTask({id, kind: 'script', label: `${id.includes('pre') ? 'pre' : 'post'} script ${id}.sh`, ...overrides});

// The issues of the job, its sequence, and everything in that.
function listIssues({workers, scripts, active = [], states = ['done', 'waiting'], extra = [], own = job}) {
    const definition = {seeds: ['a'], sequence: {frames: '1-2', perSeedDirectory: false}, scripts};
    const tasks = [...states.map((state, i) => makeTask({frame: i + 1, state})), ...extra];
    const sequences = [{sequence: 1, seed: 'a', status: 'running', frames: own.frames}];
    const lists = {
        job: {view: makeView({...definition, scripts: undefined}, null, [makeTask({id: 'setup', kind: 'setup', sequence: null, state: 'done'})])},
        1: {view: makeView(definition, 1, tasks)},
    };
    const data = {j1: {details: makeDetails(own, {definition, sequences, active}), lists}};
    const rows = buildRows(describeJobs({jobs: [own], data, workers, now: NOW}), {data, workers, open: new Set(['j1', 'j1/1']), now: NOW});
    return Object.fromEntries(rows.map(({name, issues}) => [name, issues.join()]));
}

test('says so when no worker executes the tag, on what is left and on the rows above it', () => {
    const none = {Study: '', 'Sequence 1': '', 'Frame 1': '', 'Frame 2': ''};
    const stuck = {Study: 'No worker', 'Sequence 1': 'No worker', 'Frame 1': '', 'Frame 2': 'No worker'};
    assert.deepEqual(listIssues({workers: [makeWorker()]}), none);
    assert.deepEqual(listIssues({workers: []}), stuck);
    assert.deepEqual(listIssues({workers: [makeWorker({limits: {execute: ['dedicated'], script: 2}})]}), stuck);
    // One that is stopping, or that was lost, takes nothing new.
    assert.deepEqual(listIssues({workers: [makeWorker({state: 'stopping'}), makeWorker({state: 'lost-contact'})]}), stuck);
    // Nothing looks wrong before the workers are known, or when it waits on purpose.
    assert.deepEqual(listIssues({workers: undefined}), none);
    assert.deepEqual(listIssues({workers: [], own: {...job, paused: true, status: 'paused'}}), none);
    assert.deepEqual(listIssues({workers: [], own: {...job, status: 'cancelled', finishedAt: '2026-12-31T11:00:00Z'}}), none);
});

test('a script that no worker runs is an issue, even while the frames go on', () => {
    const workers = [makeWorker({limits: {execute: ['general'], script: 0}})];
    const post = {sequence: {post: [{}]}};
    assert.deepEqual(listIssues({workers, scripts: post, extra: [script('post-1')]}), {
        Study: 'No worker',
        'Sequence 1': 'No worker',
        'Frame 1': '',
        'Frame 2': '',
        'post-1.sh': 'No worker',
    });
    // A script before the frames is over once those have started.
    const pre = listIssues({workers, scripts: {work: {pre: [{}]}}});
    assert.equal(pre.Study, '');
    const waiting = makeJob({frames: counts({total: 2, waiting: 2})});
    assert.equal(listIssues({workers, scripts: {work: {pre: [{}]}}, states: ['waiting', 'waiting'], own: waiting}).Study, 'No worker');
});

test('a frame that can not be saved is an issue on the rows above it too', () => {
    const active = [makeTask({frame: 2, state: 'running', waitingFor: '/Volumes/NAS'})];
    const workers = [makeWorker({running: [{jobId: 'j1', taskId: 's1-f2', label: '', waitingFor: '/Volumes/NAS'}]})];
    assert.deepEqual(listIssues({workers, active}), {Study: 'No drive', 'Sequence 1': 'No drive', 'Frame 1': '', 'Frame 2': 'No drive'});
});
