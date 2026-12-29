const {test} = require('node:test');
const assert = require('node:assert/strict');
const activities = require('../../src/activities');
const {RENDER_TASK, describeWork} = require('../src/window/work');
const {makeJob} = require('./data.cjs');

const job = overrides => makeJob({id: 'j1', name: 'Study', outputPath: '/renders/entropy/Study', sequenceCount: 1, ...overrides});
const read = (taskId, label, jobs = [job()]) => {
    const {kind, path, name} = describeWork({jobId: 'j1', taskId, label, waitingFor: null}, jobs);
    return [kind, ...path, name];
};

test('shows where work belongs, from the project down', () => {
    assert.deepEqual(read('s1-f12', 'capture seed1 frame 12'), ['execute', 'entropy', 'Study', 'Frame 12', RENDER_TASK]);
    assert.deepEqual(read('s1-f12-post-1', 'script grade.sh for seed1 frame 12'), ['script', 'entropy', 'Study', 'Frame 12', 'grade.sh']);
    assert.deepEqual(read('s1-post-1', 'script video/encode.sh for seed1'), ['script', 'entropy', 'Study', 'encode.sh']);
    assert.deepEqual(read('pre-2', 'script check.sh'), ['script', 'entropy', 'Study', 'check.sh']);
    assert.deepEqual(read('f3', 'capture seed3'), ['execute', 'entropy', 'Study', 'Still 3', RENDER_TASK]);
    assert.deepEqual(read('s1-setup', 'folder Study'), ['setup', 'entropy', 'Study', 'Make the folder']);
});

test('names the sequence when there are several', () => {
    assert.deepEqual(read('s2-f4', 'capture seed2 frame 4', [job({sequenceCount: 3})]), ['execute', 'entropy', 'Study', 'Sequence 2', 'Frame 4', RENDER_TASK]);
});

test('shows what it can about a job that is not in the list', () => {
    assert.deepEqual(read('s2-f4-pre-1', 'script check.sh for seed2 frame 4', []), ['script', 'Sequence 2', 'Frame 4', 'check.sh']);
});

test('calls a render what Orchestrator calls it', () => {
    assert.equal(typeof activities[RENDER_TASK], 'function');
});
