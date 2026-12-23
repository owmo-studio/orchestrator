const assert = require('node:assert/strict');
const {test} = require('node:test');
const {DEFAULT_PROFILE, loadProfile, parseProfile} = require('../src/workers/profiles');

test('the committed profiles load', () => {
    assert.deepEqual(loadProfile(DEFAULT_PROFILE), {execute: ['general'], script: 2});
    assert.deepEqual(loadProfile('Dedicated'), {execute: ['dedicated', 'general'], script: 2});
    assert.deepEqual(loadProfile('Scripts'), {execute: [], script: 4});
});

test('a setting that is left out means none of that work', () => {
    assert.deepEqual(parseProfile('a', {a: {script: 3}}), {execute: [], script: 3});
    assert.deepEqual(parseProfile('a', {a: {execute: ['dedicated']}}), {execute: ['dedicated'], script: 0});
});

test('a missing profiles file names its path', () => {
    assert.throws(() => loadProfile('default', '/missing/worker.profiles.json'), /Could not read worker profiles from \/missing/);
});

for (const [reason, name, profiles, expected] of [
    ['an unknown profile', 'b', {a: {script: 1}}, /Unknown worker profile "b". Available profiles: a/],
    ['an inherited property name', 'toString', {a: {script: 1}}, /Unknown worker profile/],
    ['an unknown setting', 'a', {a: {capture: 1}}, /unknown setting "capture". Settings: execute, script/],
    ['an unknown tag', 'a', {a: {execute: ['heavy']}}, /different tags, most important first\. Tags: general, dedicated/],
    ['the same tag twice', 'a', {a: {execute: ['general', 'general']}}, /different tags/],
    ['a tag outside a list', 'a', {a: {execute: 'general'}}, /different tags/],
    ['a negative count', 'a', {a: {script: -1}}, /whole number/],
    ['a fractional count', 'a', {a: {script: 1.5}}, /whole number/],
    ['a count given as text', 'a', {a: {script: '2'}}, /whole number/],
    ['nothing to run', 'a', {a: {execute: [], script: 0}}, /doesn't run any jobs/],
    ['an empty profile', 'a', {a: {}}, /doesn't run any jobs/],
    ['a profile that is not an object', 'a', {a: 1}, /must be an object/],
    ['a file that is not an object', 'a', [], /must be a JSON object/],
]) {
    test(`a profile with ${reason} is rejected`, () => {
        assert.throws(() => parseProfile(name, profiles), expected);
    });
}
