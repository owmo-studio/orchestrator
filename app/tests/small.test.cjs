const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {formatDate, formatDuration, formatEstimate, formatNumbers, getProject, listTags, nameArtwork} = require('../src/window/format');
const {NOTHING, selectOne, selectRange, toggle} = require('../src/window/selection');
const {parseAddress, SettingsFile} = require('../src/main/settings');

test('times and numbers read like a person would write them', () => {
    assert.deepEqual([0, 20_000, 72_000, 3_600_000, 44_880_000].map(formatDuration), ['0 s', '20 s', '1 m 12 s', '1 h 0 m', '12 h 28 m']);
    assert.deepEqual([5000, 90_000, 600_000].map(formatEstimate), ['< 1 m', '2 m', '10 m']);
    assert.equal(formatNumbers([0, 1, 2, 5, 7, 8]), '0–2, 5, 7–8');
    assert.equal(formatNumbers([1, 3, 5, 7]), '1, 3, 5 …');
    assert.equal(getProject('/drive/project/study'), 'project');
    const now = new Date(2026, 0, 1, 12);
    assert.equal(formatDate(new Date(2026, 0, 1, 9, 5).toISOString(), now), 'Today 09:05');
    assert.equal(formatDate(new Date(2025, 11, 31, 9, 5).toISOString(), now), 'Yesterday 09:05');
    assert.equal(formatDate(new Date(2025, 11, 30, 9, 5).toISOString(), now), '30 Dec 09:05');
});

test('lists the tags a worker executes, in its order', () => {
    assert.equal(listTags({execute: ['dedicated', 'general'], script: 2}), 'Dedicated, General');
    assert.equal(listTags({execute: [], script: 4}), '–');
});

test('names artwork by its address, commit or folder', () => {
    assert.equal(nameArtwork({url: 'https://art.test/?a=1'}), 'https://art.test/?a=1');
    assert.equal(nameArtwork({folder: '/art/dist', page: '/?a=1'}), '/art/dist /?a=1');
    assert.equal(nameArtwork({commit: {repo: 'https://example.com/me/art.git', ref: '0123456789abcdef'}, page: '/'}), 'art, commit 0123456');
});

test('Shift selects from the last clicked row, and Command adds or removes one', () => {
    const order = ['a', 'b', 'c', 'd'];
    const range = selectRange(selectOne('c'), 'a', order);
    assert.deepEqual([...range.keys], ['a', 'b', 'c']);
    assert.deepEqual([...selectRange(range, 'd', order).keys], ['c', 'd']);
    assert.deepEqual([...toggle(range, 'b').keys], ['a', 'c']);
    assert.deepEqual([...selectRange(NOTHING, 'b', order).keys], ['b']);
    // The row it started from is gone.
    assert.deepEqual([...selectRange(selectOne('gone'), 'b', order).keys], ['b']);
});

test('an address gets the usual port, and anything else is refused', () => {
    assert.equal(parseAddress(' my-server.local '), 'my-server.local:7233');
    assert.equal(parseAddress('10.0.0.5:7000'), '10.0.0.5:7000');
    for (const text of ['', 'http://my-server.local', 'my server', 'my-server:99999']) assert.throws(() => parseAddress(text), /Write the address like/);
});

test('settings survive a missing or broken file', t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'render-manager-settings-'));
    t.after(() => fs.rmSync(folder, {recursive: true, force: true}));
    const settings = new SettingsFile(path.join(folder, 'new', 'settings.json'));
    assert.deepEqual(settings.read(), {});
    settings.write({address: 'my-server.local:7233'});
    assert.deepEqual(settings.read(), {address: 'my-server.local:7233'});
    fs.writeFileSync(settings.path, '{"address": 5');
    assert.deepEqual(settings.read(), {});
});
