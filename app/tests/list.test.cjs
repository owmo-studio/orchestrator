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
const recent = averageTime => ({lists: {}, recent: {averageTime, latestPath: null}});
const data = {j1: recent(1000), j2: recent(60_000), j3: {lists: {}}};
const described = describeJobs({jobs, data, workers: [], now: NOW});
const ids = list => list.map(({job}) => job.id);
const sorted = (column, order) => ids(sortJobs(described, column && {column, order}));

test('every column sorts by what it means, not by its text', () => {
    assert.deepEqual(sorted(null), ['j1', 'j2', 'j3']);
    const expected = {
        name: ['j3', 'j2', 'j1'],
        project: ['j2', 'j1', 'j3'],
        status: ['j2', 'j1', 'j3'],
        progress: ['j3', 'j2', 'j1'],
        tag: ['j1', 'j2', 'j3'],
        priority: ['j3', 'j1', 'j2'],
        time: ['j1', 'j2', 'j3'],
    };
    for (const [column, keys] of Object.entries(expected)) assert.deepEqual(sorted(column, 'ascending'), keys, column);
});

test('turned around, equal jobs keep the order they run in and unknown times stay last', () => {
    assert.deepEqual(sorted('project', 'descending'), ['j1', 'j3', 'j2']);
    assert.deepEqual(sorted('time', 'descending'), ['j2', 'j1', 'j3']);
});

test('finished jobs sort by when they finished', () => {
    const finished = ['10', '12', '11'].map(hour => makeJob({id: hour, status: 'done', finishedAt: `2026-12-30T${hour}:00:00Z`}));
    const list = sortJobs(describeJobs({jobs: finished, data: {}, workers: [], now: NOW}), {column: 'time', order: 'descending'});
    assert.deepEqual(ids(list), ['12', '11', '10']);
});

test('what is inside a job stays below it', () => {
    const own = {...data, j1: {details: makeDetails(jobs[0]), lists: {job: {list: {tasks: [], total: 0}}}}};
    const rows = buildRows(sortJobs(described, {column: 'name', order: 'ascending'}), {data: own, open: new Set(['j1']), now: NOW});
    assert.deepEqual(
        rows.map(({key}) => key),
        ['j3', 'j2', 'j1', 'j1/1'],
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
    assert.deepEqual(show({project: ['moss'], status: ['paused', 'attention']}), ['j3']);
    assert.deepEqual(show({project: ['moss']}, ' STUDY '), ['j1']);
    assert.deepEqual(show({project: ['gone']}), []);
});

test('a filter lists what the jobs have, and keeps a choice that no job has any more', () => {
    const list = (name, filters = NO_FILTERS) => listChoices(described, filters, name).map(({label, count}) => `${label} ${count}`);
    assert.deepEqual(list('project'), ['coral 1', 'moss 2']);
    assert.deepEqual(list('status'), ['Needs attention 1', 'Waiting 1', 'Paused 1']);
    assert.deepEqual(list('tag'), ['Dedicated 1', 'General 2']);
    assert.deepEqual(list('priority', toggleChoice(NO_FILTERS, 'priority', 'normal')), ['Urgent 1', 'High 1', 'Normal 0', 'Low 1']);
    assert.deepEqual(toggleChoice(toggleChoice(NO_FILTERS, 'project', 'moss'), 'project', 'moss'), NO_FILTERS);
});
