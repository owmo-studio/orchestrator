const assert = require('node:assert/strict');
const {test} = require('node:test');
const {describeLayout, expandFrames, FrameList} = require('../src/window/frameList');
const {counts, makeTask} = require('./data.cjs');

// A sequence as Orchestrator keeps it, with one script after each frame if asked for.
function makeSequence(size, {hasScripts = false, head = 0, tail = 0} = {}) {
    const states = Array(size).fill('waiting');
    const own = (id, count) => Array.from({length: count}, (_, i) => makeTask({id: `${id}${i}`, kind: 'script'}));
    const describe = i => [
        makeTask({frame: i + 1, state: states[i]}),
        ...(hasScripts ? [makeTask({id: `s1-f${i + 1}-post-1`, frame: i + 1, kind: 'script', state: states[i] === 'done' ? 'done' : 'waiting'})] : []),
    ];
    const settings = {frames: `1-${size}`, perSeedDirectory: false};
    const definition = {seeds: ['a'], sequence: settings, scripts: {sequence: {pre: Array(head), post: Array(tail)}, frame: {post: hasScripts ? [{}] : []}}};
    const asked = [];
    const list = new FrameList(describeLayout(definition, 1));
    const count = state => states.filter(other => other === state).length;
    return {
        states,
        asked,
        list,
        // Asks everything the list wants, and answers with the number of questions.
        load(open = []) {
            const live = states.flatMap((state, i) => (['queued', 'running', 'failing'].includes(state) ? [describe(i)[0]] : []));
            const frames = counts({total: size, done: count('done'), skipped: count('skipped'), failing: count('failing')});
            list.update(frames, live, open);
            const all = [...own('pre', head), ...states.flatMap((_, i) => describe(i)), ...own('post', tail)];
            let questions = 0;
            for (let request = list.next(); request; request = list.next()) {
                assert.ok(++questions < 100, 'it keeps asking');
                asked.push(request);
                list.add(request, all.slice(request.offset, request.offset + request.limit), all.length);
            }
            return questions;
        },
        // What the window would count as done in every chunk.
        done: () => {
            const {chunks, rest, layout} = list.getView();
            return Array.from(chunks, (chunk, i) => chunk?.done ?? (rest === 'done' ? Math.min(100, layout.frames.length - i * 100) : rest && 0));
        },
    };
}

test('a sequence that has not started, or that is done, needs no questions', () => {
    const sequence = makeSequence(10_000);
    assert.equal(sequence.load(), 0);
    assert.deepEqual(new Set(sequence.done()), new Set([0]));
    sequence.states.fill('done');
    assert.equal(sequence.load(), 0);
    assert.deepEqual(new Set(sequence.done()), new Set([100]));
});

test('finds how far a long sequence is with a few questions, and then asks only about what changed', () => {
    const sequence = makeSequence(10_000);
    sequence.states.fill('done', 0, 9050);
    sequence.states.fill('running', 9050, 9051);
    assert.ok(sequence.load() <= 5);
    assert.deepEqual(sequence.done().slice(88), [100, 100, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(sequence.load(), 0);
    sequence.states.fill('done', 9050, 9051);
    sequence.states.fill('running', 9051, 9052);
    sequence.asked.length = 0;
    assert.equal(sequence.load(), 1);
    assert.deepEqual(sequence.asked, [{offset: 9000, limit: 100}]);
    assert.equal(sequence.done()[90], 51);
});

test('notices frames that started and ended between two looks', () => {
    const sequence = makeSequence(1000);
    sequence.states.fill('done', 0, 150);
    sequence.load();
    sequence.states.fill('done', 150, 420);
    assert.ok(sequence.load() <= 2);
    assert.deepEqual(sequence.done(), [100, 100, 100, 100, 20, 0, 0, 0, 0, 0]);
});

test('always ends up with the right counts, whatever happens', () => {
    let seed = 7;
    const random = max => (seed = (seed * 1103515245 + 12345) % 2147483648) % max;
    for (const hasScripts of [false, true]) {
        const sequence = makeSequence(750, {hasScripts, head: 1, tail: 2});
        for (let round = 0; round < 80; round++) {
            for (let i = 0; i < 25; i++) {
                const frame = Math.min(749, random(round * 10 + 20));
                const next = {waiting: ['running', 'done', 'failing'], running: ['done', 'failing'], failing: ['running', 'waiting', 'skipped', 'done']};
                const choices = next[sequence.states[frame]];
                if (choices) sequence.states[frame] = choices[random(choices.length)];
            }
            const open = [random(8)];
            sequence.load(open);
            const expected = Array.from({length: 8}, (_, i) => sequence.states.slice(i * 100, (i + 1) * 100).filter(state => state === 'done').length);
            assert.deepEqual(sequence.done(), expected, `round ${round}`);
            assert.ok(sequence.list.getView().chunks[open[0]].tasks);
        }
    }
});

test('knows where the tasks of every kind of job are', () => {
    const scripts = {work: {pre: [1], post: [1, 2]}, sequence: {pre: [1], post: [1]}, frame: {pre: [1], post: [1]}};
    const definition = {seeds: ['a', 'b'], sequence: {frames: '0-9', perSeedDirectory: true}, scripts};
    const {frames, ...sequence} = describeLayout(definition, 2);
    assert.equal(frames.length, 10);
    assert.deepEqual(sequence, {tasksPerFrame: 3, renderStep: 1, head: 2, body: 30, tail: 1});
    const own = describeLayout(definition, null);
    assert.deepEqual([own.head, own.body, own.tail, own.frames], [2, 66, 2, []]);
    const stills = describeLayout({seeds: ['a', 'b', 'c']}, null);
    assert.deepEqual([stills.head, stills.body, stills.tail, stills.frames], [1, 3, 0, [1, 2, 3]]);
    assert.deepEqual(expandFrames('5,1-3,2-4'), [5, 1, 2, 3, 4]);
});
