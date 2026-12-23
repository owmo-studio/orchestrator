const assert = require('node:assert/strict');
const {test} = require('node:test');
const {getMinimumPadding, parseFrameRanges} = require('../src/common/frameRanges');

test('frames and ranges are read in the order given', () => {
    assert.deepEqual(parseFrameRanges('5,0-2,10-10'), [
        {start: 5, end: 5},
        {start: 0, end: 2},
        {start: 10, end: 10},
    ]);
});

for (const [text, message] of [
    ['20-10', /"20-10" is reversed. Use 10-20/],
    ['0-5,9-8', /"9-8" is reversed/],
    ['', /not a frame/],
    ['1-2-3', /not a frame/],
    ['-1', /not a frame/],
    ['1, 2', /not a frame/],
    ['99999999999999999999', /too large/],
]) {
    test(`"${text}" is rejected`, () => assert.throws(() => parseFrameRanges(text), message));
}

test('padding fits the highest frame number', () => {
    const padding = text => getMinimumPadding(parseFrameRanges(text));
    assert.equal(padding('995-1005'), 4);
    assert.equal(padding('0-9'), 1);
    assert.equal(padding('0-10'), 2);
    assert.equal(padding('1000,5'), 4);
});
