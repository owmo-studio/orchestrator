const assert = require('node:assert/strict');
const {test} = require('node:test');
const {JobLoader} = require('../src/window/jobLoader');
const {counts, makeDetails, makeJob, makeTask} = require('./data.cjs');

function setUp() {
    const lab = {asked: [], time: 0, data: {}, job: makeJob({frames: counts({total: 5, done: 1})}), details: {}, error: undefined};
    const ask = (name, answer) => {
        lab.asked.push(name);
        if (lab.error) throw new Error(lab.error);
        return answer;
    };
    const api = {
        getJob: async () => ask('job', makeDetails(lab.job, lab.details)),
        listTasks: async (_, {sequence = null, offset, limit}) => {
            const frames = [1, 2, 3, 4, 5].map(frame => makeTask({frame, state: frame <= lab.job.frames.done ? 'done' : 'waiting'}));
            const tasks = sequence === null ? [makeTask({id: 'setup', kind: 'setup', sequence: null}), ...frames] : frames;
            return ask(`list ${sequence}`, {tasks: tasks.slice(offset, offset + limit), total: tasks.length});
        },
        getRecentFrames: async () => ask('recent', {averageTime: 1000, latestPath: null}),
    };
    const loader = new JobLoader(
        api,
        data => (lab.data = data),
        () => lab.time,
    );
    lab.load = async ({needsDetails = true, needsPlaces = needsDetails, running = '', lists = [null, 1]} = {}) => {
        lab.asked = [];
        await loader.load([{job: lab.job, needsDetails, needsPlaces, running, lists: lists.map(sequence => ({sequence, open: []}))}]);
        return lab.asked;
    };
    return Object.assign(lab, {loader});
}

test('asks nothing twice while nothing changes', async () => {
    const lab = setUp();
    assert.deepEqual(await lab.load(), ['job', 'list null', 'list 1', 'recent']);
    assert.deepEqual(await lab.load(), []);
    lab.time += 5000;
    assert.deepEqual(await lab.load(), ['job']);
});

test('loads a list again when its tasks changed, and not the others', async () => {
    const lab = setUp();
    await lab.load();
    lab.job = {...lab.job, frames: counts({total: 5, done: 2})};
    assert.deepEqual(await lab.load(), ['job', 'list 1', 'recent']);
});

test('a closed job only loads its latest frames, and a finished one never loads again', async () => {
    const lab = setUp();
    assert.deepEqual(await lab.load({needsDetails: false, lists: []}), ['recent']);
    lab.job = {...lab.job, finishedAt: '2026-12-31T12:00:00Z'};
    await lab.load();
    lab.time += 60_000;
    assert.deepEqual(await lab.load(), []);
});

test('after a change everything about the job is asked again', async () => {
    const lab = setUp();
    await lab.load();
    lab.loader.expire();
    assert.deepEqual(await lab.load(), ['job']);
});

test('keeps what it has when no worker answers, and waits longer before it tries again', async () => {
    const lab = setUp();
    await lab.load();
    lab.time += 5000;
    lab.error = 'No worker answered';
    await lab.load();
    assert.equal(lab.data.j1.error, 'No worker answered');
    assert.ok(lab.data.j1.details);
    lab.time += 5000;
    assert.deepEqual(await lab.load(), []);
    lab.time += 10_000;
    lab.error = undefined;
    await lab.load();
    assert.equal(lab.data.j1.error, undefined);
});

test('a request that comes while it is busy uses the newest one', async () => {
    const lab = setUp();
    const first = lab.loader.load([{job: lab.job, needsDetails: true, needsPlaces: false, running: '', lists: []}]);
    await lab.loader.load([{job: lab.job, needsDetails: true, needsPlaces: false, running: '', lists: [{sequence: 1, open: []}]}]);
    await first;
    assert.ok(lab.asked.includes('list 1'));
});

test('a closed job only asks where its frames are, and not too often', async () => {
    const lab = setUp();
    const closed = {needsDetails: false, needsPlaces: true, lists: []};
    // Its own scripts aren't needed, so it leaves those out.
    assert.deepEqual(await lab.load(closed), ['job', 'list 1', 'recent']);
    lab.time += 60_000;
    assert.deepEqual(await lab.load(closed), []);
    assert.deepEqual(await lab.load({...closed, running: 's1-f2'}), ['job']);
    lab.job = {...lab.job, frames: counts({total: 5, done: 2})};
    lab.time += 5000;
    assert.deepEqual(await lab.load(closed), ['recent']);
    lab.time += 10_000;
    assert.deepEqual(await lab.load(closed), ['job', 'list 1']);
});
