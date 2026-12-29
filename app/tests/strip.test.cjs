const assert = require('node:assert/strict');
const {test} = require('node:test');
const {drawStrip, joinRuns, stripOfStates} = require('../src/window/strip');

const draw = runs => drawStrip(runs).map(({state, start, size}) => `${state} ${(start * 100).toFixed(1)}+${(size * 100).toFixed(1)}`);

test('a strip has one part for each frame while they fit', () => {
    assert.deepEqual(draw(stripOfStates(['done', 'failing', 'done', 'queued', 'waiting'])), [
        'done 0.0+20.0',
        'failing 20.0+20.0',
        'done 40.0+20.0',
        'queued 60.0+20.0',
        'waiting 80.0+20.0',
    ]);
    assert.deepEqual(draw([]), []);
});

test('with more frames than fit, a part shows the most important state in it', () => {
    const long = joinRuns([
        {state: 'done', count: 5055},
        {state: 'failing', count: 1},
        {state: 'done', count: 1050},
        {state: 'running', count: 2},
        {state: 'waiting', count: 3892},
    ]);
    // The part with frames 6100 to 6200 has a running one, so it isn't done.
    assert.deepEqual(draw(long), ['done 0.0+50.0', 'failing 50.0+1.0', 'done 51.0+10.0', 'running 61.0+1.0', 'waiting 62.0+38.0']);
    // It only looks done when every frame in it is.
    assert.deepEqual(
        draw([
            {state: 'done', count: 199},
            {state: 'waiting', count: 1},
        ]),
        ['done 0.0+99.0', 'waiting 99.0+1.0'],
    );
});

test('every part agrees with its frames, for any length', () => {
    const order = ['failing', 'running', 'queued', 'waiting', 'skipped', 'done'];
    let seed = 3;
    const random = max => (seed = (seed * 1103515245 + 12345) % 2147483648) % max;
    for (const total of [1, 7, 99, 100, 101, 257, 1150]) {
        const states = Array.from({length: total}, () => order[random(97) < 80 ? 5 : random(6)]);
        const length = Math.min(total, 100);
        const expected = Array.from({length}, (_, i) => {
            const own = states.slice(Math.floor((i * total) / length), Math.floor(((i + 1) * total) / length));
            return order.find(state => own.includes(state));
        });
        const drawn = drawStrip(stripOfStates(states)).flatMap(({state, size}) => Array(Math.round(size * length)).fill(state));
        assert.deepEqual(drawn, expected, `${total} frames`);
    }
});
