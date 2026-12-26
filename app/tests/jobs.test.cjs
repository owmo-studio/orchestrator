const assert = require('node:assert/strict');
const {test} = require('node:test');
const {change, getRecentFrames, listTasks, previewSkip} = require('../src/main/jobs');
const {makeTask} = require('./data.cjs');

const page = (tasks, {offset = 0, limit = 500} = {}) => ({tasks: tasks.slice(offset, offset + limit), total: tasks.length});

function fakeJobs(overrides) {
    const calls = [];
    const record =
        name =>
        async (...args) =>
            void calls.push([name, ...args]);
    const names = ['retry', 'skip', 'pause', 'resume', 'cancel', 'setPriority', 'flush'];
    return {calls, ...Object.fromEntries(names.map(name => [name, record(name)])), ...overrides};
}

test('reads every page of a long sequence', async () => {
    const tasks = Array.from({length: 1201}, (_, frame) => makeTask({frame}));
    const asked = [];
    const jobs = fakeJobs({listTasks: async (_, filter) => (asked.push(filter), page(tasks, filter))});
    assert.equal((await listTasks(jobs, 'j1', 1)).tasks.length, 1201);
    assert.deepEqual(
        asked.map(({offset, sequence}) => [offset, sequence]),
        [
            [0, 1],
            [500, 1],
            [1000, 1],
        ],
    );
});

test("only reads the ends of the list for a job's own scripts", async () => {
    const own = (id, kind) => makeTask({id, kind, sequence: null});
    const tasks = [own('setup', 'setup'), own('pre1', 'script'), ...Array.from({length: 5000}, (_, frame) => makeTask({frame})), own('post1', 'script')];
    const jobs = fakeJobs({
        getJob: async () => ({definition: {sequence: {}, scripts: {work: {pre: [{}], post: [{}]}}}}),
        listTasks: async (_, filter) => page(tasks, filter),
    });
    const {tasks: found} = await listTasks(jobs, 'j1', null);
    assert.deepEqual(
        found.map(({id}) => id),
        ['setup', 'pre1', 'post1'],
    );
});

test('takes the average time and the newest image from the latest frames', async () => {
    const done = (frame, start, end) =>
        makeTask({frame, state: 'done', startedAt: new Date(start).toISOString(), finishedAt: new Date(end).toISOString(), outputPath: `/${frame}.png`});
    const jobs = fakeJobs({listTasks: async () => page([done(1, 0, 9000), done(2, 1000, 4000)])});
    assert.deepEqual(await getRecentFrames(jobs, 'j1', 2), {averageTime: 6000, latestPath: '/1.png'});
    assert.deepEqual(await getRecentFrames(fakeJobs({listTasks: async () => page([])}), 'j1', 0), {averageTime: null, latestPath: null});
});

test('pausing and changing priority also take back work that has not started', async () => {
    const jobs = fakeJobs();
    await change(jobs, {type: 'pause', jobIds: ['j1', 'j2']});
    await change(jobs, {type: 'priority', jobIds: ['j1'], priority: 'high'});
    await change(jobs, {type: 'resume', jobIds: ['j1']});
    assert.deepEqual(jobs.calls, [['pause', 'j1'], ['pause', 'j2'], ['flush'], ['setPriority', 'j1', 'high'], ['flush'], ['resume', 'j1']]);
});

test('one job that fails does not stop the others, and nothing is sent twice', async () => {
    const asked = [];
    const cancel = async id => {
        asked.push(id);
        if (id === 'j1') throw new Error('No worker answered');
    };
    const result = await change(fakeJobs({cancel}), {type: 'cancel', jobIds: ['j1', 'j2']});
    assert.deepEqual(result, {changed: ['j2'], failed: [{jobId: 'j1', message: 'No worker answered'}], warning: null});
    assert.deepEqual(asked, ['j1', 'j2']);
});

test('says so when a job was paused but its handed-out work was not taken back', async () => {
    const flush = async () => {
        throw new Error('No worker answered');
    };
    const {changed, warning} = await change(fakeJobs({flush}), {type: 'pause', jobIds: ['j1']});
    assert.deepEqual(changed, ['j1']);
    assert.match(warning, /may still run first\. No worker answered/);
});

test('a preview names the failing tasks it would skip, and what needs them', async () => {
    const failing = [makeTask({frame: 2, state: 'failing'})];
    const script = makeTask({id: 's1-post1', kind: 'script', label: 'post script encode.sh'});
    const jobs = fakeJobs({
        getJob: async id => ({failing: id === 'j1' ? failing : []}),
        previewSkip: async () => ({tasks: [...failing, script], total: 2}),
    });
    const chosen = ['j1', 'j2'].map(jobId => ({jobId, taskIds: null}));
    assert.deepEqual(await previewSkip(jobs, chosen), [{jobId: 'j1', taskIds: ['s1-f2'], total: 2, also: ['post script encode.sh, sequence 1']}]);
});
