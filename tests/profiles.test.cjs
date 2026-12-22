const assert = require('node:assert/strict');
const {test} = require('node:test');
const {DEFAULT_PROFILE, loadProfile, parseProfile} = require('../src/workers/profiles');

test('the committed profiles load', () => {
    assert.deepEqual(loadProfile(DEFAULT_PROFILE), {capture: 1, captureHeavy: 0, script: 2});
    assert.deepEqual(loadProfile('HeavyGPU'), {capture: 0, captureHeavy: 1, script: 0});
    assert.deepEqual(loadProfile('Scripts'), {capture: 0, captureHeavy: 0, script: 4});
});

test('missing job types count as zero', () => {
    assert.deepEqual(parseProfile('a', {a: {script: 3}}), {capture: 0, captureHeavy: 0, script: 3});
});

test('a missing profiles file names its path', () => {
    assert.throws(() => loadProfile('default', '/missing/worker.profiles.json'), /Could not read worker profiles from \/missing/);
});

for (const [reason, name, profiles, expected] of [
    ['an unknown profile', 'b', {a: {script: 1}}, /Unknown worker profile "b". Available profiles: a/],
    ['an inherited property name', 'toString', {a: {script: 1}}, /Unknown worker profile/],
    ['an unknown job type', 'a', {a: {scripts: 1}}, /unknown job type "scripts"/],
    ['a negative count', 'a', {a: {script: -1}}, /whole number/],
    ['a fractional count', 'a', {a: {script: 1.5}}, /whole number/],
    ['a count given as text', 'a', {a: {script: '2'}}, /whole number/],
    ['only zero counts', 'a', {a: {capture: 0, script: 0}}, /doesn't run any jobs/],
    ['an empty profile', 'a', {a: {}}, /doesn't run any jobs/],
    ['two ordinary captures', 'a', {a: {capture: 2}}, /only one capture at a time/],
    ['both capture types', 'a', {a: {capture: 1, captureHeavy: 1}}, /only one capture at a time/],
    ['a profile that is not an object', 'a', {a: 1}, /must be an object/],
    ['a file that is not an object', 'a', [], /must be a JSON object/],
]) {
    test(`a profile with ${reason} is rejected`, () => {
        assert.throws(() => parseProfile(name, profiles), expected);
    });
}
