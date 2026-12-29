const assert = require('node:assert/strict');
const {test} = require('node:test');
const {buildRows, describeJobs, findOpenLists} = require('../src/window/tree');
const {describeLayout} = require('../src/window/frameList');
const {counts, makeDetails, makeJob, makeTask, makeView, NOW, secondsAgo} = require('./data.cjs');

const build = ({jobs = [makeJob()], data = {}, workers = [], open = []}) =>
    buildRows(describeJobs({jobs, data, workers, now: NOW}), {data, open: new Set(open), now: NOW});
const show = rows => rows.map(({level, name, state, note}) => [level, name, state ?? '', note].join('|'));
const SETTINGS = {fps: 24, padding: 4, perSeedDirectory: false};
// A job with one sequence, and what was loaded about it. `tasks` has every task of the sequence.
const load = (job, tasks, {definition, ...details} = {}) => {
    const full = {seeds: ['a'], sequence: {...SETTINGS, frames: tasks.flatMap(({kind, frame}) => (kind === 'execute' ? [frame] : [])).join()}, ...definition};
    const own = makeView({...full, scripts: undefined}, null, [makeTask({id: 'setup', kind: 'setup', sequence: null, state: 'done'})]);
    return {details: makeDetails(job, {...details, definition: full}), lists: {job: {view: own}, 1: {view: makeView(full, 1, tasks)}}};
};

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

test('up to 100 frames are listed one by one, in their order, whatever their state', () => {
    const job = makeJob({frames: counts({total: 5})});
    const failing = [makeTask({frame: 3, state: 'failing', retryAt: secondsAgo(-90)})];
    const running = makeTask({frame: 4, state: 'running', startedAt: secondsAgo(72)});
    const script = makeTask({id: 's1-post-1', kind: 'script', label: 'post script encode.sh'});
    const tasks = [makeTask({frame: 1, state: 'done'}), makeTask({frame: 2, state: 'done'}), ...failing, running, makeTask({frame: 5}), script];
    const definition = {scripts: {sequence: {post: [{}]}}};
    const data = {j1: load(job, tasks, {definition, failing, active: [running]})};
    const rows = build({jobs: [job], data, open: ['j1', 'j1/1']});
    assert.deepEqual(show(rows), [
        '0|Study|waiting|',
        '1|Sequence 1|rendering|',
        '2|Frame 1|done|',
        '2|Frame 2|done|',
        '2|Frame 3|failing|Tries again in 1 m 30 s',
        '2|Frame 4|rendering|1 m 12 s so far',
        '2|Frame 5|waiting|',
        '2|encode.sh|waiting|',
    ]);
    assert.equal(new Set(rows.map(({key}) => key)).size, rows.length);
});

test('more than 100 frames are in fixed chunks, each with its own progress', () => {
    const job = makeJob({frames: counts({total: 250, done: 120})});
    const failing = [makeTask({frame: 7, state: 'failing', error: 'broken'})];
    const running = makeTask({frame: 122, state: 'running', startedAt: secondsAgo(1)});
    const tasks = Array.from({length: 250}, (_, i) => makeTask({frame: i + 1, state: i < 121 && i !== 6 ? 'done' : 'waiting'}));
    const data = {j1: load(job, tasks, {failing, active: [running]})};
    const rows = build({jobs: [job], data, open: ['j1', 'j1/1']});
    const chunks = rows.slice(2).map(({name, state, frames}) => [name, state, frames.done, frames.total]);
    assert.deepEqual(chunks, [
        ['Frames 1–100', 'failing', 99, 100],
        ['Frames 101–200', 'rendering', 21, 100],
        ['Frames 201–250', 'waiting', 0, 50],
    ]);
    // A right-click on the chunk reaches the frame that fails.
    assert.deepEqual(rows[2].tasks, failing);
    const opened = build({jobs: [job], data, open: ['j1', 'j1/1', rows[3].key]});
    assert.equal(opened.length, rows.length + 100);
    assert.deepEqual(show(opened).slice(4, 5).concat(show(opened).slice(24, 27)), [
        '3|Frame 101|done|',
        '3|Frame 121|done|',
        '3|Frame 122|rendering|1 s so far',
        '3|Frame 123|waiting|',
    ]);
});

test('a chunk that was not loaded shows what is known of it', () => {
    const settings = {seeds: ['a'], sequence: {...SETTINGS, frames: '1-250'}};
    const view = rest => ({layout: describeLayout(settings, 1), head: [], tail: [], chunks: Array(3).fill(undefined), rest});
    const show3 = (rest, job = makeJob()) => {
        const details = makeDetails(job, {definition: settings});
        const data = {j1: {details, lists: {1: {view: view(rest)}}}};
        const rows = build({jobs: [job], data, open: ['j1', 'j1/1', 'j1/1/c2']});
        return rows.filter(({kind, level}) => kind === 'frames' || level === 3).map(({name, state, frames}) => `${name} ${state} ${frames?.done}`);
    };
    const loading = 'Loading… undefined undefined';
    assert.deepEqual(show3('done'), ['Frames 1–100 done 100', 'Frames 101–200 done 100', 'Frames 201–250 done 50', loading]);
    assert.deepEqual(show3(undefined).slice(0, 1), ['Frames 1–100 undefined undefined']);
    // Nothing waits any more once the job was cancelled.
    assert.deepEqual(show3('waiting', makeJob({status: 'cancelled', finishedAt: secondsAgo(1)})).slice(0, 1), ['Frames 1–100 cancelled 0']);
});

test('a frame with scripts opens, and shows how many of its tasks are done', () => {
    const job = makeJob({frames: counts({total: 1})});
    const script = makeTask({id: 's1-f1-post-1', frame: 1, kind: 'script', label: 'post script grade.sh'});
    const definition = {scripts: {frame: {post: [{}]}}};
    const data = {j1: load(job, [makeTask({frame: 1, state: 'done'}), script], {definition})};
    const rows = build({jobs: [job], data, open: ['j1', 'j1/1', 'j1/1/f1']});
    assert.deepEqual(show(rows).slice(2), ['2|Frame 1|waiting|', '3|Render|done|', '3|grade.sh|waiting|']);
    assert.deepEqual([rows[2].frames.done, rows[2].frames.total, rows[3].frames], [1, 2, undefined]);
});

test('what runs and fails now wins over a list that was loaded earlier', () => {
    const job = makeJob();
    const active = [makeTask({frame: 2, state: 'running', startedAt: secondsAgo(1)})];
    const data = {j1: load(job, [makeTask({frame: 1, state: 'running'}), makeTask({frame: 2, state: 'queued'})], {active})};
    assert.deepEqual(show(build({data, open: ['j1', 'j1/1']})).slice(2), ['2|Frame 1|waiting|', '2|Frame 2|rendering|1 s so far']);
});

test('stills are listed right below their job, and its last scripts below all sequences', () => {
    const still = (frame, state) => makeTask({id: `f${frame}`, sequence: null, frame, seed: `seed${frame}`, state});
    const setup = makeTask({id: 'setup', kind: 'setup', sequence: null, state: 'done'});
    const job = makeJob({sequenceCount: 0});
    const loadStills = tasks => {
        const definition = {seeds: tasks.map(({seed}) => seed)};
        return {details: makeDetails(job, {definition, sequences: []}), lists: {job: {view: makeView(definition, null, [setup, ...tasks])}}};
    };
    const rows = build({jobs: [job], data: {j1: loadStills([still(1, 'done'), still(2, 'waiting')])}, open: ['j1']});
    assert.deepEqual(show(rows).slice(1), ['1|Still 1|done|', '1|Still 2|waiting|']);
    assert.equal(rows[1].hint, 'seed1');
    const many = Array.from({length: 101}, (_, i) => still(i + 1, 'waiting'));
    assert.deepEqual(show(build({jobs: [job], data: {j1: loadStills(many)}, open: ['j1']})).slice(1), ['1|Stills 1–100|waiting|', '1|Still 101|waiting|']);

    const script = (id, label) => makeTask({id, kind: 'script', label, sequence: null});
    const definition = {seeds: ['a'], sequence: {...SETTINGS, frames: '1'}, scripts: {work: {pre: [{}], post: [{}]}}};
    const own = makeView(definition, null, [setup, script('pre-1', 'pre script a.sh'), makeTask({frame: 1}), script('post-1', 'post script b.sh')]);
    const ordered = build({data: {j1: {details: makeDetails(makeJob(), {definition}), lists: {job: {view: own}}}}, open: ['j1']});
    assert.deepEqual(
        ordered.map(({name}) => name),
        ['Study', 'a.sh', 'Sequence 1', 'b.sh'],
    );
});

test('a problem shows below the job, and what was loaded before stays', () => {
    assert.equal(build({open: ['j1']})[1].name, 'Loading…');
    assert.equal(build({data: {j1: {lists: {}, error: 'No worker answered'}}, open: ['j1']})[1].name, 'No worker answered');
    const data = {j1: {...load(makeJob(), [makeTask({frame: 1})]), error: 'No worker answered'}};
    assert.deepEqual(
        build({data, open: ['j1', 'j1/1']}).map(({name}) => name),
        ['Study', 'No worker answered', 'Sequence 1', 'Frame 1'],
    );
});

test('knows which lists and chunks are open', () => {
    const open = new Set(['j1', 'j1/2', 'j1/2/c3', 'j1/2/f9', 'j1/job/c1', 'j2/1']);
    assert.deepEqual(findOpenLists('j1', open), [
        {sequence: null, open: [1]},
        {sequence: 2, open: [3]},
    ]);
});

test('the strips of a job and its sequences show every frame at its own place', () => {
    const job = makeJob({frames: counts({total: 6, done: 2, failing: 1, active: 1, waiting: 2})});
    const failing = [makeTask({frame: 1, state: 'failing'})];
    const active = [makeTask({frame: 4, state: 'running'}), makeTask({frame: 5, state: 'queued'})];
    const tasks = ['waiting', 'done', 'done', 'waiting', 'waiting', 'waiting'].map((state, i) => makeTask({frame: i + 1, state}));
    const data = {j1: load(job, tasks, {failing, active})};
    const places = [
        {state: 'failing', count: 1},
        {state: 'done', count: 2},
        {state: 'running', count: 1},
        {state: 'waiting', count: 2},
    ];
    const rows = build({jobs: [job], data, open: ['j1']});
    assert.deepEqual([rows[0].strip, rows[1].strip], [places, places]);
    const totals = [
        {state: 'done', count: 2},
        {state: 'failing', count: 1},
        {state: 'waiting', count: 3},
    ];
    // Until the places are known, and once a job ended after they were loaded, it shows how many there are.
    assert.deepEqual(build({jobs: [job]})[0].strip, totals);
    assert.deepEqual(build({jobs: [{...job, finishedAt: secondsAgo(1)}], data})[0].strip, totals);
});
