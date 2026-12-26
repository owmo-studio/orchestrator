const assert = require('node:assert/strict');
const {test} = require('node:test');
const {buildRows, describeJobs} = require('../src/window/tree');
const {counts, makeDetails, makeJob, makeTask, NOW, secondsAgo} = require('./data.cjs');

const build = ({jobs = [makeJob()], data = {}, workers = [], open = []}) =>
    buildRows(describeJobs({jobs, data, workers, now: NOW}), {data, open: new Set(open), now: NOW});
const show = rows => rows.map(({level, name, state, note}) => [level, name, state ?? '', note].join('|'));
const lists = tasks => ({lists: {job: {list: {tasks: [], total: 0}}, 1: {list: {tasks, total: tasks.length}}}});

test('a job that was handed out but that no worker has started is waiting', () => {
    const job = makeJob({frames: counts({total: 2, active: 2})});
    const queued = makeDetails(job, {active: [makeTask({frame: 1, state: 'queued'})]});
    assert.equal(build({jobs: [job]})[0].state, 'waiting');
    assert.equal(build({jobs: [job], data: {j1: {details: queued, lists: {}}}})[0].state, 'waiting');
    assert.equal(build({jobs: [job], workers: [{running: [{jobId: 'j1'}]}]})[0].state, 'rendering');
    assert.equal(build({jobs: [job], workers: [{running: [{jobId: 'another'}]}]})[0].state, 'waiting');
});

test('the time left depends on the latest frames and on how many workers render', () => {
    const job = makeJob({frames: counts({total: 100, done: 30, skipped: 10})});
    const data = {j1: {lists: {}, recent: {averageTime: 60_000, latestPath: null}}};
    const worker = {running: [{jobId: 'j1'}]};
    assert.equal(build({jobs: [job]})[0].time, '');
    assert.equal(build({jobs: [job], data})[0].time, '1 h 0 m');
    assert.equal(build({jobs: [job], data, workers: [worker, worker]})[0].time, '30 m');
});

test('frames in a row with the same state share a line, but what fails or runs has its own', () => {
    const job = makeJob();
    const failing = [3, 4].map(frame => makeTask({frame, state: 'failing', retryAt: secondsAgo(-90)}));
    const running = makeTask({frame: 5, state: 'running', startedAt: secondsAgo(72)});
    const done = [1, 2].map(frame => makeTask({frame, state: 'done'}));
    const waiting = [6, 7, 9].map(frame => makeTask({frame}));
    const script = makeTask({id: 's1-post1', kind: 'script', label: 'post script encode.sh'});
    const data = {j1: {details: makeDetails(job, {failing, active: [running]}), ...lists([...done, ...failing, running, ...waiting, script])}};
    const rows = build({data, open: ['j1', 'j1/1']});
    assert.deepEqual(show(rows), [
        '0|Study|waiting|',
        '1|Sequence 1|rendering|',
        '2|Frames 1–2|done|',
        '2|Frame 3|failing|Tries again in 1 m 30 s',
        '2|Frame 4|failing|Tries again in 1 m 30 s',
        '2|Frame 5|rendering|1 m 12 s so far',
        '2|Frames 6–7, 9|waiting|',
        '2|encode.sh|waiting|',
    ]);
    const opened = build({data, open: ['j1', 'j1/1', rows[2].key]});
    assert.deepEqual(show(opened).slice(2, 5), ['2|Frames 1–2|done|', '3|Frame 1|done|', '3|Frame 2|done|']);
    assert.equal(new Set(opened.map(({key}) => key)).size, opened.length);
});

test('what runs and fails now wins over a list that was loaded earlier', () => {
    const job = makeJob();
    const loaded = lists([makeTask({frame: 1, state: 'running'}), makeTask({frame: 2, state: 'queued'})]);
    const data = {j1: {details: makeDetails(job, {active: [makeTask({frame: 2, state: 'running', startedAt: secondsAgo(1)})]}), ...loaded}};
    assert.deepEqual(show(build({data, open: ['j1', 'j1/1']})).slice(2), ['2|Frame 1|waiting|', '2|Frame 2|rendering|1 s so far']);
});

test('stills are listed right below their job, and its last scripts below all sequences', () => {
    const still = (frame, state) => makeTask({id: `f${frame}`, sequence: null, frame, seed: `seed${frame}`, state});
    const job = makeJob({sequenceCount: 0});
    const stills = {
        details: makeDetails(job, {definition: {}, sequences: []}),
        lists: {job: {list: {tasks: [still(1, 'done'), still(2, 'waiting')], total: 2}}},
    };
    const rows = build({jobs: [job], data: {j1: stills}, open: ['j1']});
    assert.deepEqual(show(rows).slice(1), ['1|Still 1|done|', '1|Still 2|waiting|']);
    assert.equal(rows[1].hint, 'seed1');

    const script = (id, label) => makeTask({id, kind: 'script', label, sequence: null});
    const own = {list: {tasks: [script('pre1', 'pre script a.sh'), script('post1', 'post script b.sh')], total: 2}};
    const ordered = build({data: {j1: {details: makeDetails(makeJob()), lists: {job: own}}}, open: ['j1']});
    assert.deepEqual(
        ordered.map(({name}) => name),
        ['Study', 'a.sh', 'Sequence 1', 'b.sh'],
    );
});

test('a problem shows below the job, and what was loaded before stays', () => {
    assert.equal(build({open: ['j1']})[1].name, 'Loading…');
    assert.equal(build({data: {j1: {lists: {}, error: 'No worker answered'}}, open: ['j1']})[1].name, 'No worker answered');
    const data = {j1: {details: makeDetails(makeJob()), error: 'No worker answered', ...lists([makeTask({frame: 1})])}};
    assert.deepEqual(
        build({data, open: ['j1', 'j1/1']}).map(({name}) => name),
        ['Study', 'No worker answered', 'Sequence 1', 'Frame 1'],
    );
});

test('says how many tasks are not shown', () => {
    const data = {j1: {details: makeDetails(makeJob()), lists: {job: {list: {tasks: [], total: 0}}, 1: {list: {tasks: [makeTask({frame: 1})], total: 1201}}}}};
    assert.equal(build({data, open: ['j1', 'j1/1']}).at(-1).name, '1,200 more tasks not shown');
});
