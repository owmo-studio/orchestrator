const assert = require('node:assert/strict');
const {test} = require('node:test');
const {JobPlan} = require('../src/jobs/plan');
const {defineJob, OUTPUT_PATH} = require('./helpers/jobs.cjs');

const POOLS = ['setup', 'script', 'execute-general', 'execute-dedicated'];
const result = {machine: 'm1', startedAt: 1000, finishedAt: 2000};
const script = name => ({path: `/scripts/${name}.sh`});

// A plan whose folder is ready, so frames and scripts can start.
function openPlan(definition) {
    const plan = new JobPlan(definition);
    plan.finish(plan.take('setup').id, 1, result);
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
function runAll(plan, onTask = task => plan.finish(task.id, 1, result)) {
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

test('scripts and frames get the folders and arguments they always had', () => {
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
        plan.finish(task.id, 1, result);
    });
    assert.deepEqual(tasks['pre-1'].scriptArgs, ['work', 'pre']);
    assert.equal(tasks['pre-1'].directory, OUTPUT_PATH);
    assert.deepEqual(tasks['s1-pre-1'].scriptArgs, ['sequence', 'pre', 'a', '640', '480', '4', '24', '2', '']);
    assert.equal(tasks['s1-pre-1'].directory, `${OUTPUT_PATH}/a`);
    assert.deepEqual(tasks['s1-f6-pre-1'].scriptArgs, ['frame', 'pre', 'a', '640', '480', '4', '24', '', '6', 'x', 'y']);
    assert.equal(tasks['s1-f6'].frame, 6);
    assert.equal(tasks['s1-f6'].directory, `${OUTPUT_PATH}/a`);

    const stills = openPlan(defineJob({seeds: ['a', 'b'], sequence: undefined, scripts: {frame: {post: [script('f2')]}}}));
    const stillTasks = [];
    runAll(stills, task => {
        stillTasks.push(task);
        stills.finish(task.id, 1, result);
    });
    assert.deepEqual(stillTasks.map(({id}) => id).sort(), ['f1', 'f1-post-1', 'f2', 'f2-post-1']);
    assert.deepEqual(stillTasks.find(({id}) => id === 'f2-post-1').scriptArgs, ['frame', 'post', 'b', '640', '480', '', '', '', '']);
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
    for (const id of ids.slice(1)) plan.finish(id, 1, result);
    assert.equal(plan.countReady('execute-general'), 0, 'the first sequence has no folder yet');
    assert.equal(plan.take('execute-general'), undefined);
    plan.finish('s1-setup', 1, result);
    assert.equal(plan.countReady('execute-general'), 10);
    assert.equal(plan.take('execute-general').id, 's1-f1');
});

test('a sequence whose folder failed holds up no other sequence', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b'], sequence: {frames: '1', fps: 1, padding: 1, perSeedDirectory: true}}));
    takeAll(plan, 'setup');
    plan.finish('s2-setup', 1, result);
    plan.suspend('s1-setup');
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
        const [active, suspended] = [new Set(), new Set()];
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
                if (random(4) === 0) {
                    plan.suspend(id);
                    suspended.add(id);
                } else plan.finish(id, 1, result);
            }
            const waiting = some([...suspended, undefined]);
            if (waiting) {
                suspended.delete(waiting);
                if (random(2) || waiting.endsWith('setup')) plan.retry([waiting]);
                else plan.skip([waiting]);
            }
        }
        const {total, done, skipped} = plan.countFrames();
        assert.equal(done + skipped, total);
    }
});

test('a job with too many suspended tasks starts nothing new until some are dealt with', () => {
    const plan = openPlan(defineJob({sequence: {frames: '1-5000', fps: 24, padding: 4, perSeedDirectory: false}}));
    for (let i = 0; i < 100; i++) {
        const {id} = plan.take('execute-general');
        plan.recordFailure(id, 3, {message: 'x'.repeat(50_000), machine: 'm1', failedAt: 1});
        plan.suspend(id);
    }
    assert.equal(plan.countReady('execute-general'), 0);
    assert.equal(plan.take('execute-general'), undefined);
    assert.ok(JSON.stringify(plan.state).length < 300_000);
    plan.skip(['s1-f1']);
    assert.equal(plan.take('execute-general').id, 's1-f101');
    plan.retry(['s1-f2']);
    assert.equal(plan.take('execute-general').id, 's1-f2');
});

test('a long error keeps its start, and the end that usually holds the cause', () => {
    const plan = openPlan(defineJob());
    plan.take('execute-general');
    plan.recordFailure('s1-f1', 1, {message: `Script exited with code 1. ${'banner '.repeat(2000)}No such encoder`, machine: 'm1', failedAt: 1});
    const {error} = plan.listActive()[0];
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
    for (const {id} of takeAll(plan, 'execute-general')) plan.release(id, 0);
    assert.deepEqual(plan.countFrames(), {total: 3, waiting: 3, active: 0, suspended: 0, skipped: 0, done: 0});
});

test('a suspended frame holds back only what needs it, and runs first once it is retried', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b'], scripts: {sequence: {post: [script('encode')]}}}));
    plan.take('execute-general');
    plan.recordFailure('s1-f1', 3, {message: 'broken', machine: 'm2', failedAt: 5000});
    plan.suspend('s1-f1');
    const first = plan.take('execute-general');
    assert.equal(first.id, 's1-f2');
    assert.deepEqual(
        plan.listSuspended().map(({id, error, runs, state, machine, finishedAt}) => ({id, error, runs, state, machine, finishedAt})),
        [{id: 's1-f1', error: 'broken', runs: 3, state: 'suspended', machine: 'm2', finishedAt: '1970-01-01T00:00:05.000Z'}],
    );
    assert.equal(plan.listSequences()[0].status, 'needs-attention');
    plan.finish(first.id, 1, result);

    plan.retry(['s1-f1']);
    const retried = plan.take('execute-general');
    assert.deepEqual([retried.id, retried.start], ['s1-f1', 2]);
    assert.equal(plan.listActive()[0].runs, 0);
    assert.equal(plan.listActive()[0].error, 'broken');
    plan.finish('s1-f1', 1, result);
    assert.equal(plan.take('script'), undefined, 'frame 3 is still to come');
    plan.finish(plan.take('execute-general').id, 1, result);
    assert.equal(plan.take('script').id, 's1-post-1');
});

test('skipping a frame lets its sequence go on, skips the scripts that need it, and is final', () => {
    const plan = openPlan(defineJob({scripts: {frame: {post: [script('convert')]}, sequence: {post: [script('encode')]}}}));
    plan.take('execute-general');
    plan.suspend('s1-f1');
    const order = runAll(plan);
    assert.deepEqual([...order].sort(), ['s1-f2', 's1-f2-post-1', 's1-f3', 's1-f3-post-1']);
    plan.skip(['s1-f1']);
    assert.deepEqual(runAll(plan), ['s1-post-1']);
    assert.equal(plan.isFinished, true);
    assert.deepEqual(plan.countFrames(), {total: 3, waiting: 0, active: 0, suspended: 0, skipped: 1, done: 2});
    assert.deepEqual(
        plan.listTasks({states: ['skipped']}).tasks.map(({id}) => id),
        ['s1-f1', 's1-f1-post-1'],
    );
    assert.throws(() => plan.retry(['s1-f1']), /s1-f1 is skipped, not suspended/);
    assert.throws(() => plan.skip(['s1-f2']), /s1-f2 is done, not suspended/);
    assert.throws(() => plan.retry(['s9-f9']), /no task called s9-f9/);
});

test('retry and skip change nothing when one of the tasks is wrong', () => {
    const plan = openPlan(defineJob());
    plan.take('execute-general');
    plan.suspend('s1-f1');
    for (const change of ['retry', 'skip']) assert.throws(() => plan[change](['s1-f1', 's1-f2']), /s1-f2 is waiting/);
    assert.deepEqual(
        plan.listSuspended().map(({id}) => id),
        ['s1-f1'],
    );
});

test('creating a folder cannot be skipped', () => {
    const plan = new JobPlan(defineJob());
    plan.take('setup');
    plan.suspend('setup');
    assert.throws(() => plan.skip(['setup']), /can't be skipped/);
});

test('a suspended sequence script lets the next sequence start', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b'], scripts: {sequence: {pre: [script('s1')]}}}));
    plan.take('script');
    plan.suspend('s1-pre-1');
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
        plan.finish(task.id, 1, result);
        plan = new JobPlan(definition, JSON.parse(JSON.stringify(plan.state)));
    }
    assert.deepEqual(order, expected);
    assert.equal(plan.isFinished, true);
});

test('tasks can be listed by state, sequence and page', () => {
    const plan = openPlan(defineJob({seeds: ['a', 'b']}));
    plan.finish(plan.take('execute-general').id, 2, result);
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
            runs: 2,
            error: null,
            machine: 'm1',
            startedAt: '1970-01-01T00:00:01.000Z',
            finishedAt: '1970-01-01T00:00:02.000Z',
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
    for (let i = 0; i < 20_000; i++) plan.finish(plan.take('execute-general').id, 1, result);
    assert.ok(JSON.stringify(plan.state).length < 500_000);
    const started = performance.now();
    assert.equal(plan.listTasks({states: ['suspended']}).total, 0);
    assert.ok(performance.now() - started < 1500);
    assert.equal(plan.countFrames().done, 20_000);
});
