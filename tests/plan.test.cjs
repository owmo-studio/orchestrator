const assert = require('node:assert/strict');
const {test} = require('node:test');
const {JobPlan} = require('../src/jobs/plan');
const {defineJob, OUTPUT_PATH} = require('./helpers/jobs.cjs');

const POOLS = ['setup', 'script', 'execute-general', 'execute-dedicated'];
const MINUTE = 60_000;
const result = {machine: 'm1', startedAt: 1000, finishedAt: 2000};
const failure = {message: 'broken', machine: 'm2', failedAt: 5000};
const listIds = tasks => tasks.map(({id}) => id);
const listSkipped = plan => listIds(plan.listTasks({states: ['skipped']}).tasks);
const script = name => ({path: `/scripts/${name}.sh`});

// A plan whose folder is ready, so frames and scripts can start.
function openPlan(definition) {
    const plan = new JobPlan(definition);
    plan.finish(plan.take('setup').id, result);
    return plan;
}

function takeAny(plan) {
    for (const pool of POOLS) {
        const task = plan.take(pool);
        if (task) return task;
    }
    return undefined;
}

// Runs a plan with one task at a time, and returns the order.
function runAll(plan, onTask = task => plan.finish(task.id, result)) {
    const order = [];
    for (;;) {
        const task = takeAny(plan);
        if (!task) return order;
        order.push(task.id);
        onTask(task);
    }
}

function takeAll(plan, pool) {
    const tasks = [];
    for (let task = plan.take(pool); task; task = plan.take(pool)) tasks.push(task);
    return tasks;
}

const allScripts = {
    work: {pre: [script('w1'), script('w2')], post: [script('w3')]},
    sequence: {pre: [script('s1')], post: [script('s2')]},
    frame: {pre: [script('f1')], post: [script('f2')]},
};

test('every task of a sequence job runs once, in order', () => {
    const plan = new JobPlan(
        defineJob({
            seeds: ['a', 'b'],
            sequence: {frames: '5', fps: 24, padding: 4, perSeedDirectory: true},
            scripts: allScripts,
        }),
    );
    const sequence = n => [`s${n}-setup`, `s${n}-pre-1`, `s${n}-f5-pre-1`, `s${n}-f5`, `s${n}-f5-post-1`, `s${n}-post-1`];
    const order = runAll(plan);
    assert.deepEqual([...order].sort(), ['setup', 'pre-1', 'pre-2', ...sequence(1), ...sequence(2), 'post-1'].sort());
    assert.deepEqual(order.slice(0, 3), ['setup', 'pre-1', 'pre-2']);
    assert.equal(order.at(-1), 'post-1');
    for (const n of [1, 2])
        assert.deepEqual(
            order.filter(id => id.startsWith(`s${n}-`)),
            sequence(n),
        );
    assert.equal(plan.isFinished, true);
});

// What a script is told, leaving out what doesn't apply.
const toldTo = ({variables}) => Object.fromEntries(Object.entries(variables).filter(([, value]) => value !== ''));

test('scripts and frames get their folders, and scripts are told what they run for', () => {
    const plan = openPlan(
        defineJob({
            seeds: ['a'],
            sequence: {frames: '5-6', fps: 24, padding: 4, perSeedDirectory: true},
            scripts: {...allScripts, frame: {pre: [{path: '/scripts/f1.sh', args: ['x', 'y']}]}},
        }),
    );
    const tasks = {};
    runAll(plan, task => {
        tasks[task.id] = task;
        plan.finish(task.id, result);
    });
    const names = ['EVENT', 'WHEN', 'SEED', 'WIDTH', 'HEIGHT', 'PADDING', 'FRAMERATE', 'COUNT', 'FRAME'];
    assert.deepEqual(Object.keys(tasks['pre-1'].variables), names, 'every name is there, even without a value');
    assert.deepEqual(toldTo(tasks['pre-1']), {EVENT: 'work', WHEN: 'pre'});
    assert.equal(tasks['pre-1'].directory, OUTPUT_PATH);
    const common = {SEED: 'a', WIDTH: '640', HEIGHT: '480', PADDING: '4', FRAMERATE: '24'};
    assert.deepEqual(toldTo(tasks['s1-pre-1']), {EVENT: 'sequence', WHEN: 'pre', ...common, COUNT: '2'});
    assert.equal(tasks['s1-pre-1'].directory, `${OUTPUT_PATH}/a`);
    assert.deepEqual(toldTo(tasks['s1-f6-pre-1']), {EVENT: 'frame', WHEN: 'pre', ...common, FRAME: '6'});
    assert.deepEqual(tasks['s1-f6-pre-1'].script.args, ['x', 'y']);
    assert.equal(tasks['s1-f6'].frame, 6);
    assert.equal(tasks['s1-f6'].directory, `${OUTPUT_PATH}/a`);

    const stills = openPlan(defineJob({seeds: ['a', 'b'], sequence: undefined, scripts: {frame: {post: [script('f2')]}}}));
    const stillTasks = [];
    runAll(stills, task => {
        stillTasks.push(task);
        stills.finish(task.id, result);
    });
    assert.deepEqual(stillTasks.map(({id}) => id).sort(), ['f1', 'f1-post-1', 'f2', 'f2-post-1']);
    const still = stillTasks.find(({id}) => id === 'f2-post-1');
    assert.deepEqual(toldTo(still), {EVENT: 'frame', WHEN: 'post', SEED: 'b', WIDTH: '640', HEIGHT: '480'});
    assert.equal(stills.listTasks().tasks.find(({id}) => id === 'f2').outputPath, `${OUTPUT_PATH}/b.png`);
});

test('one sequence is handed out in full before the next one starts', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b', 'c']}));
    assert.equal(plan.countReady('execute-general'), 9);
    assert.deepEqual(
        takeAll(plan, 'execute-general').map(({id}) => id),
        ['s1-f1', 's1-f2', 's1-f3', 's2-f1', 's2-f2', 's2-f3', 's3-f1', 's3-f2', 's3-f3'],
    );
});

test('overlapping ranges render each frame once', () => {
    const sequence = {
        frames: '3-5,1-4',
        fps: 24,
        padding: 4,
        perSeedDirectory: false,
    };
    const plan = openPlan(defineJob({sequence}));
    assert.deepEqual(runAll(plan), ['s1-f3', 's1-f4', 's1-f5', 's1-f1', 's1-f2']);
});

test('a running frame script does not keep the next sequence from starting', () => {
    const plan = openPlan(
        defineJob({
            seeds: ['a', 'b'],
            sequence: {frames: '1', fps: 1, padding: 1, perSeedDirectory: false},
            scripts: {frame: {pre: [script('f1')]}},
        }),
    );
    assert.deepEqual(
        takeAll(plan, 'script').map(({id}) => id),
        ['s1-f1-pre-1', 's2-f1-pre-1'],
    );
});

test('folders are made ahead of time, and frames still start in the order of their sequences', () => {
    const oneFrame = {frames: '1', fps: 1, padding: 1, perSeedDirectory: true};
    const plan = openPlan(defineJob({seeds: Array.from({length: 30}, (_, i) => `seed${i}`), sequence: oneFrame}));
    const ids = Array.from({length: 10}, (_, i) => `s${i + 1}-setup`);
    assert.deepEqual(
        takeAll(plan, 'setup').map(({id}) => id),
        ids,
    );
    for (const id of ids.slice(1)) plan.finish(id, result);
    assert.equal(plan.countReady('execute-general'), 0, 'the first sequence has no folder yet');
    assert.equal(plan.take('execute-general'), undefined);
    plan.finish('s1-setup', result);
    assert.equal(plan.countReady('execute-general'), 10);
    assert.equal(plan.take('execute-general').id, 's1-f1');
});

test('a sequence whose folder failed holds up no other sequence', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b'], sequence: {frames: '1', fps: 1, padding: 1, perSeedDirectory: true}}));
    takeAll(plan, 'setup');
    plan.finish('s2-setup', result);
    plan.fail('s1-setup', failure);
    assert.equal(plan.take('execute-general').id, 's2-f1');
});

test('a job never asks for a spot it has no use for, whatever happens to its tasks', () => {
    let seed = 1;
    const random = limit => (seed = (seed * 48271) % 2147483647) % limit;
    const some = options => options[random(options.length)];
    for (let round = 0; round < 150; round++) {
        const scripts = {};
        for (const event of ['work', 'sequence', 'frame'])
            if (random(2)) scripts[event] = some([{pre: [script('x')]}, {post: [script('y')]}, allScripts[event]]);
        const sequence = random(5) ? {frames: some(['1', '1-3', '1-12']), fps: 1, padding: 2, perSeedDirectory: random(2) === 0} : undefined;
        const definition = defineJob({seeds: ['a', 'b', 'c', 'd'].slice(random(4)), sequence, scripts});
        const plan = new JobPlan(definition);
        const active = new Set();
        for (let steps = 0; !plan.isFinished; steps++) {
            assert.ok(steps < 5000, 'the job never finishes');
            for (const pool of POOLS) {
                const copy = new JobPlan(definition, structuredClone(plan.state));
                const [taken, ready] = [takeAll(copy, pool).length, plan.countReady(pool)];
                assert.ok(taken >= ready && taken > 0 === ready > 0, `asked for ${ready} and used ${taken} ${pool} spots in ${JSON.stringify(definition)}`);
            }
            const pool = some(POOLS);
            const task = random(3) ? plan.take(pool) : undefined;
            if (task) active.add(task.id);
            const id = some([...active, undefined]);
            if (id) {
                active.delete(id);
                if (random(4) === 0) plan.fail(id, failure);
                else plan.finish(id, result);
            }
            if (random(20) === 0) plan.endWaits(plan.nextRetryAt);
            const failing = some([...listIds(plan.listFailing()), undefined]);
            if (failing && random(2)) plan.retry([failing]);
            else if (failing && random(2)) {
                const before = listSkipped(plan);
                const {tasks, total} = plan.previewSkip([failing]);
                plan.skip([failing]);
                if (active.delete(failing)) plan.release(failing);
                assert.deepEqual(
                    listSkipped(plan),
                    listIds(plan.listTasks().tasks).filter(task => before.includes(task) || listIds(tasks).includes(task)),
                );
                assert.equal(total, tasks.length);
            }
        }
        const {total, done, skipped} = plan.countFrames();
        assert.equal(done + skipped, total);
    }
});

test('a job with too many failing tasks starts nothing new until some of them work or are skipped', () => {
    const plan = openPlan(defineJob({sequence: {frames: '1-5000', fps: 24, padding: 4, perSeedDirectory: false}}));
    for (let i = 0; i < 100; i++) plan.fail(plan.take('execute-general').id, {...failure, message: 'x'.repeat(50_000)});
    assert.equal(plan.countReady('execute-general'), 0);
    assert.equal(plan.take('execute-general'), undefined);
    assert.ok(JSON.stringify(plan.state).length < 300_000);

    // They run again themselves, and make no room for new ones while they do.
    plan.endWaits(plan.nextRetryAt);
    assert.equal(takeAll(plan, 'execute-general').length, 100);
    plan.finish('s1-f1', result);
    assert.equal(plan.take('execute-general').id, 's1-f101');
    for (const id of ['s1-f2', 's1-f101']) plan.fail(id, failure);
    assert.equal(plan.countReady('execute-general'), 0);
    plan.skip(['s1-f2']);
    assert.equal(plan.take('execute-general').id, 's1-f102');
});

test('a failed task gives up its spot and waits, twice as long each time and a day at most', () => {
    const plan = openPlan(defineJob({sequence: {frames: '1', fps: 24, padding: 4, perSeedDirectory: false}}));
    const waits = [];
    let now = 0;
    for (let failures = 1; failures <= 13; failures++) {
        assert.equal(plan.take('execute-general').id, 's1-f1');
        plan.fail('s1-f1', {...failure, failedAt: now});
        assert.deepEqual(plan.listHeld(), []);
        waits.push((plan.nextRetryAt - now) / MINUTE);
        now = plan.nextRetryAt;
        plan.endWaits(now - 1);
        assert.equal(plan.countReady('execute-general'), 0);
        plan.endWaits(now);
        assert.equal(plan.countReady('execute-general'), 1);
        assert.equal(plan.nextRetryAt, undefined);
    }
    assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 1440, 1440]);
});

test('a retry ends the wait at once, and the next one is a minute again', () => {
    const plan = openPlan(defineJob());
    for (let failures = 1; failures <= 3; failures++) {
        plan.take('execute-general');
        plan.fail('s1-f1', failure);
        if (failures < 3) plan.endWaits(plan.nextRetryAt);
    }
    assert.equal(plan.countFailing(), 1);
    plan.retry(['s1-f1']);
    assert.equal(plan.countFailing(), 0);
    assert.equal(plan.take('execute-general').id, 's1-f1');
    plan.fail('s1-f1', failure);
    assert.equal(plan.nextRetryAt, failure.failedAt + MINUTE);
});

test('a long error keeps its start, and the end that usually holds the cause', () => {
    const plan = openPlan(defineJob());
    plan.take('execute-general');
    plan.fail('s1-f1', {...failure, message: `Script exited with code 1. ${'banner '.repeat(2000)}No such encoder`});
    const {error} = plan.listFailing()[0];
    assert.ok(error.length < 2100);
    assert.match(error, /^Script exited with code 1\. banner[^]*…[^]*No such encoder$/);
});

test('tasks that a worker has picked up are listed as running', () => {
    const plan = openPlan(defineJob());
    takeAll(plan, 'execute-general');
    assert.deepEqual(
        plan.listTasks({states: ['running']}, ['s1-f2']).tasks.map(({id, state}) => [id, state]),
        [['s1-f2', 'running']],
    );
    assert.equal(plan.listTasks({states: ['queued']}, ['s1-f2']).total, 2);
});

test('frames that were stopped by a cancel are not counted as active', () => {
    const plan = openPlan(defineJob());
    for (const {id} of takeAll(plan, 'execute-general')) plan.release(id);
    assert.deepEqual(plan.countFrames(), {total: 3, waiting: 3, active: 0, failing: 0, skipped: 0, done: 0});
});

test('a failing frame holds back only what needs it, and runs first once its wait is over', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b'], scripts: {sequence: {post: [script('encode')]}}}));
    plan.take('execute-general');
    plan.fail('s1-f1', failure);
    const first = plan.take('execute-general');
    assert.equal(first.id, 's1-f2');
    const pick = ({id, error, failures, state, machine, finishedAt, retryAt}) => ({id, error, failures, state, machine, finishedAt, retryAt});
    const expected = {id: 's1-f1', error: 'broken', failures: 1, machine: 'm2'};
    const waiting = {...expected, state: 'failing', finishedAt: '1970-01-01T00:00:05.000Z', retryAt: '1970-01-01T00:01:05.000Z'};
    assert.deepEqual(plan.listFailing().map(pick), [waiting]);
    assert.equal(plan.listSequences()[0].status, 'needs-attention');
    plan.finish(first.id, result);

    plan.endWaits(plan.nextRetryAt);
    const retried = plan.take('execute-general');
    assert.deepEqual([retried.id, retried.start, retried.failures], ['s1-f1', 2, 1]);
    // It counts as failing until it works.
    const running = {...expected, state: 'queued', finishedAt: null, retryAt: null};
    assert.deepEqual(plan.listFailing().map(pick), [running]);
    assert.deepEqual(plan.listActive().map(pick), [running]);
    plan.finish('s1-f1', result);
    assert.equal(plan.countFailing(), 0);
    assert.equal(plan.take('script'), undefined, 'frame 3 is still to come');
    plan.finish(plan.take('execute-general').id, result);
    assert.equal(plan.take('script').id, 's1-post-1');
});

// Runs a job with two scripts at every point. One task fails and is skipped, and everything else works.
function skipInFullJob(failingId) {
    const pair = name => ({pre: [script(`${name}1`), script(`${name}2`)], post: [script(`${name}3`), script(`${name}4`)]});
    const sequence = {frames: '1-2', fps: 24, padding: 4, perSeedDirectory: true};
    const plan = new JobPlan(defineJob({seeds: ['a', 'b'], sequence, scripts: {work: pair('w'), sequence: pair('s'), frame: pair('f')}}));
    const all = listIds(plan.listTasks().tasks);
    const ran = runAll(plan, ({id}) => {
        if (id !== failingId) return plan.finish(id, result);
        plan.fail(id, failure);
    });
    const {tasks, total} = plan.previewSkip([failingId]);
    assert.deepEqual(listSkipped(plan), [], 'looking changes nothing');
    plan.skip([failingId]);
    const skipped = listSkipped(plan);
    assert.deepEqual([listIds(tasks), total], [skipped, skipped.length]);
    ran.push(...runAll(plan));
    assert.equal(plan.isFinished, true, 'the job is done');
    assert.deepEqual([...ran.filter(id => id !== failingId), ...skipped].sort(), [...all].sort(), 'everything else ran');
    return {plan, all, skipped};
}

test('skipping a task skips everything that needs it, and the rest of the job carries on', () => {
    const jobPost = ['post-1', 'post-2'];
    const sequencePost = ['s1-post-1', 's1-post-2', ...jobPost];
    const framePost = ['s1-f1-post-1', 's1-f1-post-2', ...sequencePost];
    const expected = {
        'post-1': jobPost,
        'post-2': ['post-2'],
        's1-post-1': sequencePost,
        's1-post-2': ['s1-post-2', ...jobPost],
        's1-f1': ['s1-f1', ...framePost],
        's1-f1-pre-2': ['s1-f1-pre-2', 's1-f1', ...framePost],
        's1-f1-post-1': framePost,
        's1-f1-post-2': ['s1-f1-post-2', ...sequencePost],
    };
    for (const [id, skipped] of Object.entries(expected)) assert.deepEqual(skipInFullJob(id).skipped, skipped, id);

    // Skipping what comes before a sequence's frames skips the whole sequence, but no other one.
    for (const [id, before] of [
        ['s1-setup', []],
        ['s1-pre-2', ['s1-setup', 's1-pre-1']],
    ]) {
        const {plan, all, skipped} = skipInFullJob(id);
        assert.deepEqual(
            skipped,
            all.filter(task => (task.startsWith('s1-') && !before.includes(task)) || jobPost.includes(task)),
        );
        assert.deepEqual(plan.countFrames(), {total: 4, waiting: 0, active: 0, failing: 0, skipped: 2, done: 2});
        assert.deepEqual(
            plan.listSequences().map(({status, frames}) => [status, frames.skipped, frames.done]),
            [
                ['done', 2, 0],
                ['done', 0, 2],
            ],
        );
    }
    // Before the job's own frames, it skips the rest of the job.
    for (const id of ['setup', 'pre-2']) {
        const {plan, all, skipped} = skipInFullJob(id);
        assert.deepEqual(skipped, all.slice(all.indexOf(id)));
        assert.equal(plan.countFrames().skipped, 4);
    }
    // A frame whose script was skipped still has its image.
    assert.equal(skipInFullJob('s1-f1-post-1').plan.countFrames().done, 4);
    assert.equal(skipInFullJob('s1-f1').plan.countFrames().done, 3);
});

test('a skipped encode does not run the script that deletes its frames', () => {
    const plan = openPlan(defineJob({scripts: {sequence: {post: [script('encode'), script('delete-frames')]}}}));
    const order = runAll(plan, ({id}) => (id === 's1-post-1' ? plan.fail(id, failure) : plan.finish(id, result)));
    assert.deepEqual(order, ['s1-f1', 's1-f2', 's1-f3', 's1-post-1']);
    plan.skip(['s1-post-1']);
    assert.equal(takeAny(plan), undefined);
    assert.equal(plan.isFinished, true);
});

test('a skip is final, and only failing tasks can be skipped or retried', () => {
    const plan = openPlan(defineJob());
    plan.take('execute-general');
    plan.fail('s1-f1', failure);
    for (const change of ['retry', 'skip', 'previewSkip']) assert.throws(() => plan[change](['s1-f1', 's1-f2']), /s1-f2 is waiting, not failing/);
    assert.deepEqual(listIds(plan.listFailing()), ['s1-f1'], 'nothing changed');
    plan.skip(['s1-f1']);
    assert.deepEqual(runAll(plan), ['s1-f2', 's1-f3']);
    for (const change of ['retry', 'skip']) {
        assert.throws(() => plan[change](['s1-f1']), /s1-f1 is skipped, not failing/);
        assert.throws(() => plan[change](['s1-f2']), /s1-f2 is done, not failing/);
        assert.throws(() => plan[change](['s9-f9']), /no task called s9-f9/);
    }
});

test('a failing task that is running again is skipped once it has stopped, however it ends', () => {
    for (const end of [plan => plan.fail('s1-f1', failure), plan => plan.release('s1-f1'), plan => plan.finish('s1-f1', result)]) {
        const plan = openPlan(
            defineJob({sequence: {frames: '1', fps: 24, padding: 4, perSeedDirectory: false}, scripts: {sequence: {post: [script('encode')]}}}),
        );
        plan.take('execute-general');
        plan.fail('s1-f1', failure);
        plan.endWaits(plan.nextRetryAt);
        plan.take('execute-general');
        assert.deepEqual(listIds(plan.previewSkip(['s1-f1']).tasks), ['s1-f1', 's1-post-1']);
        plan.skip(['s1-f1']);
        assert.deepEqual(
            plan.listHeld().map(({id, isSkipping}) => [id, isSkipping]),
            [['s1-f1', true]],
            'it keeps its spot until then',
        );
        end(plan);
        assert.deepEqual(listSkipped(plan), ['s1-f1', 's1-post-1']);
        assert.equal(plan.isFinished, true);
    }
});

test('a failing sequence script lets the next sequence start', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b'], scripts: {sequence: {pre: [script('s1')]}}}));
    plan.take('script');
    plan.fail('s1-pre-1', failure);
    assert.equal(plan.take('script').id, 's2-pre-1');
});

test('a plan can be saved as plain data at any point, and carries on the same', () => {
    const definition = defineJob({seeds: ['a', 'b'], scripts: allScripts});
    const expected = runAll(new JobPlan(definition));
    let plan = new JobPlan(definition);
    const order = [];
    for (;;) {
        const task = takeAny(plan);
        if (!task) break;
        order.push(task.id);
        plan = new JobPlan(definition, structuredClone(plan.state));
        plan.finish(task.id, result);
        plan = new JobPlan(definition, JSON.parse(JSON.stringify(plan.state)));
    }
    assert.deepEqual(order, expected);
    assert.equal(plan.isFinished, true);
});

test('tasks can be listed by state, sequence and page', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b']}));
    plan.fail(plan.take('execute-general').id, failure);
    plan.endWaits(plan.nextRetryAt);
    plan.finish(plan.take('execute-general').id, result);
    plan.take('execute-general');
    assert.equal(plan.listTasks().total, 7);
    assert.deepEqual(plan.listTasks({states: ['done'], sequence: 1}).tasks, [
        {
            id: 's1-f1',
            kind: 'execute',
            label: 'execute',
            sequence: 1,
            frame: 1,
            seed: 'a',
            state: 'done',
            failures: 1,
            error: null,
            machine: 'm1',
            startedAt: '1970-01-01T00:00:01.000Z',
            finishedAt: '1970-01-01T00:00:02.000Z',
            retryAt: null,
            outputPath: `${OUTPUT_PATH}/a.0001.png`,
            waitingFor: null,
        },
    ]);
    assert.deepEqual(
        plan.listTasks({states: ['queued']}).tasks.map(({id}) => id),
        ['s1-f2'],
    );
    assert.deepEqual(plan.listTasks({sequence: 2, offset: 1, limit: 1}), {tasks: [plan.listTasks({sequence: 2}).tasks[1]], total: 3});
});

test('a very large job stays small to save and quick to list', () => {
    const seeds = Array.from({length: 1000}, (_, i) => `${i}`.padStart(64, '0'));
    const plan = openPlan(defineJob({seeds, sequence: {frames: '1-1000', fps: 24, padding: 4, perSeedDirectory: false}}));
    for (let i = 0; i < 20_000; i++) plan.finish(plan.take('execute-general').id, result);
    assert.ok(JSON.stringify(plan.state).length < 500_000);
    const started = performance.now();
    assert.equal(plan.listTasks({states: ['failing']}).total, 0);
    assert.ok(performance.now() - started < 1500);
    assert.equal(plan.countFrames().done, 20_000);
});
