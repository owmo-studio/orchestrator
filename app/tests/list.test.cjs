const assert = require('node:assert/strict');
const {test} = require('node:test');
const {filterJobs, listChoices, NO_FILTERS, toggleChoice} = require('../src/window/filter');
const {nextSort, sortJobs} = require('../src/window/sort');
const {buildRows, describeJobs} = require('../src/window/tree');
const {counts, makeDetails, makeJob, NOW} = require('./data.cjs');

const jobs = [
    makeJob({
        id: 'j1',
        name: 'Study 10',
        outputPath: '/drive/moss/a',
        priority: 'high',
        tag: 'dedicated',
        status: 'waiting',
        frames: counts({total: 100, done: 90}),
    }),
    makeJob({id: 'j2', name: 'study 2', outputPath: '/drive/coral/b', priority: 'low', status: 'needs-attention', frames: counts({total: 10, done: 1})}),
    makeJob({id: 'j3', name: 'Another', outputPath: '/drive/moss/c', priority: 'urgent', status: 'paused', frames: counts({total: 10})}),
];
const data = {};
const described = describeJobs({jobs, data, workers: [], now: NOW});
const ids = list => list.map(({job}) => job.id);
const sorted = (column, order) => ids(sortJobs(described, column && {column, order}));

test('every column sorts by what it means, not by its text', () => {
    assert.deepEqual(sorted(null), ['j1', 'j2', 'j3']);
    const expected = {
        name: ['j3', 'j2', 'j1'],
        project: ['j2', 'j1', 'j3'],
        status: ['j2', 'j1', 'j3'],
        issue: ['j1', 'j2', 'j3'],
        progress: ['j3', 'j2', 'j1'],
        tag: ['j1', 'j2', 'j3'],
        priority: ['j3', 'j1', 'j2'],
    };
    for (const [column, keys] of Object.entries(expected)) assert.deepEqual(sorted(column, 'ascending'), keys, column);
});

test('turned around, equal jobs keep the order they run in', () => {
    assert.deepEqual(sorted('project', 'descending'), ['j1', 'j3', 'j2']);
});

test('finished jobs sort by when they finished', () => {
    const finished = ['10', '12', '11'].map(hour => makeJob({id: hour, status: 'done', finishedAt: `2026-12-30T${hour}:00:00Z`}));
    const list = sortJobs(describeJobs({jobs: finished, data: {}, workers: [], now: NOW}), {column: 'finished', order: 'descending'});
    assert.deepEqual(ids(list), ['12', '11', '10']);
});

test('finished jobs sort by how long they took, with unknown ones last', () => {
    const finishedAt = '2026-12-30T12:00:00Z';
    const finished = ['a', 'b', 'c'].map(id => makeJob({id, status: 'done', finishedAt}));
    const data = {b: {lists: {}, startedAt: '2026-12-30T11:00:00Z'}, c: {lists: {}, startedAt: '2026-12-30T11:59:00Z'}};
    const rows = describeJobs({jobs: finished, data, workers: [], now: NOW});
    assert.deepEqual(
        rows.map(({row}) => row.elapsed),
        [null, 3_600_000, 60_000],
    );
    assert.deepEqual(ids(sortJobs(rows, {column: 'elapsed', order: 'ascending'})), ['c', 'b', 'a']);
    assert.deepEqual(ids(sortJobs(rows, {column: 'elapsed', order: 'descending'})), ['b', 'c', 'a']);
});

test('what is inside a job stays below it', () => {
    const own = {...data, j1: {details: makeDetails(jobs[0]), lists: {}}};
    const rows = buildRows(sortJobs(described, {column: 'name', order: 'ascending'}), {data: own, workers: [], open: new Set(['j1']), now: NOW});
    assert.deepEqual(
        rows.map(({key}) => key),
        ['j3', 'j2', 'j1', 'j1/job/message', 'j1/1'],
    );
});

test('a third click goes back to the order the jobs run in', () => {
    const first = nextSort(null, 'name');
    const second = nextSort(first, 'name');
    assert.deepEqual([first.order, second.order, nextSort(second, 'name')], ['ascending', 'descending', null]);
    assert.deepEqual(nextSort(second, 'project'), {column: 'project', order: 'ascending'});
});

test('choices of one filter add up, and different filters narrow each other', () => {
    const show = (filters, query = '') => ids(filterJobs(described, {...NO_FILTERS, ...filters}, query));
    assert.deepEqual(show({}), ['j1', 'j2', 'j3']);
    assert.deepEqual(show({priority: ['urgent']}), ['j3']);
    assert.deepEqual(show({tag: ['general']}), ['j2', 'j3']);
    assert.deepEqual(show({priority: ['urgent', 'high']}), ['j1', 'j3']);
    assert.deepEqual(show({project: ['moss'], status: ['paused', 'failing']}), ['j3']);
    assert.deepEqual(show({project: ['moss']}, ' STUDY '), ['j1']);
    assert.deepEqual(show({project: ['gone']}), []);
});

test('a filter lists what the jobs have, and keeps a choice that no job has any more', () => {
    const list = (name, filters = NO_FILTERS) => listChoices(described, filters, name).map(({label, count}) => `${label} ${count}`);
    assert.deepEqual(list('project'), ['coral 1', 'moss 2']);
    assert.deepEqual(list('status'), ['Failing 1', 'Pending 1', 'Paused 1']);
    assert.deepEqual(list('tag'), ['Dedicated 1', 'General 2']);
    assert.deepEqual(list('priority', toggleChoice(NO_FILTERS, 'priority', 'normal')), ['Urgent 1', 'High 1', 'Normal 0', 'Low 1']);
    assert.deepEqual(toggleChoice(toggleChoice(NO_FILTERS, 'project', 'moss'), 'project', 'moss'), NO_FILTERS);
});
