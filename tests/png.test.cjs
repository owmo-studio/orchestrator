const assert = require('node:assert/strict');
const {test} = require('node:test');
const {assertCompletePng} = require('../src/common/png');
const {chunk, makePng} = require('./helpers/png.cjs');

const png = makePng(40, 30, 128);

test('a complete PNG that matches its canvas passes', () => {
    assertCompletePng(png, 40, 30);
});

test('an empty image names the canvas size', () => {
    assert.throws(() => assertCompletePng(Buffer.alloc(0), 16385, 16385), /no image for the 16385 × 16385 px canvas/);
});

test('a PNG cut short at any byte is rejected', () => {
    for (let length = 0; length < png.length; length++) assert.throws(() => assertCompletePng(png.subarray(0, length), 40, 30), `cut at ${length}`);
});

test('a PNG with a changed byte in any chunk is rejected', () => {
    for (let i = 0; i < png.length; i++) {
        const damaged = Buffer.from(png);
        damaged[i] ^= 0xff;
        assert.throws(() => assertCompletePng(damaged, 40, 30), `changed at ${i}`);
    }
});

test('a PNG of another size is rejected', () => {
    assert.throws(() => assertCompletePng(png, 80, 60), /is 40 × 30 px, which doesn't match the 80 × 60 px canvas/);
});

test('a PNG without image data is rejected', () => {
    const header = png.subarray(0, 33);
    assert.throws(() => assertCompletePng(Buffer.concat([header, chunk('IEND', Buffer.alloc(0))]), 40, 30), /no image data/);
});
