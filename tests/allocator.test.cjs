const assert = require('node:assert/strict');
const {test} = require('node:test');
const {perPool, SpotAllocator} = require('../src/jobs/allocator');

const report = (id, waiting, overrides = {}) => ({
    id,
    priority: 'normal',
    submittedAt: '2030-01-01T00:00:00.000Z',
    waiting: {...perPool(() => 0), ...waiting},
    held: perPool(() => []),
    starting: [],
    queueStartedAt: 1,
    received: perPool(() => 0),
    ...overrides,
});

function grants(allocator) {
    const spots = [];
    for (let spot = allocator.next(); spot; spot = allocator.next()) spots.push(`${spot.jobId} ${spot.pool}`);
    return spots;
}

test('spots go to the highest priority, then the first submitted', () => {
    const allocator = new SpotAllocator(7, 1);
    allocator.report(report('newer', {capture: 5}, {submittedAt: '2030-01-02T00:00:00.000Z'}));
    allocator.report(report('low', {capture: 5}, {priority: 'low', submittedAt: '2029-01-01T00:00:00.000Z'}));
    allocator.report(report('older', {capture: 3}));
    allocator.report(report('high', {capture: 1}, {priority: 'high', submittedAt: '2030-01-03T00:00:00.000Z'}));
    allocator.report(report('urgent', {capture: 1}, {priority: 'urgent', submittedAt: '2030-01-04T00:00:00.000Z'}));
    assert.deepEqual(grants(allocator), [
        'urgent capture',
        'high capture',
        'older capture',
        'older capture',
        'older capture',
        'newer capture',
        'newer capture',
    ]);
});

test('a full pool does not hold up the others', () => {
    const allocator = new SpotAllocator(2, 1);
    allocator.report(report('a', {captureHeavy: 9}));
    allocator.report(report('b', {capture: 1, script: 1}));
    assert.deepEqual(grants(allocator).sort(), ['a captureHeavy', 'a captureHeavy', 'b capture', 'b script']);
});

test('a spot counts from when it is sent until its task ends', () => {
    const allocator = new SpotAllocator(2, 1);
    allocator.report(report('a', {capture: 5}));
    assert.equal(grants(allocator).length, 2);
    // The job reports before it has received the second spot.
    allocator.report(report('a', {capture: 4}, {received: {...perPool(() => 0), capture: 1}, held: {...perPool(() => []), capture: ['a/1']}}));
    assert.deepEqual(grants(allocator), []);
    // One task ended, and a repeated report changes nothing.
    const later = report('a', {capture: 3}, {received: {...perPool(() => 0), capture: 2}, held: {...perPool(() => []), capture: ['a/2']}});
    allocator.report(later);
    allocator.report(later);
    assert.deepEqual(grants(allocator), ['a capture']);
});

test('a job gives back a spot it received and did not use', () => {
    const allocator = new SpotAllocator(1, 1);
    allocator.report(report('a', {capture: 1}));
    allocator.report(report('b', {capture: 1}));
    assert.deepEqual(grants(allocator), ['a capture']);
    allocator.report(report('a', {}, {received: {...perPool(() => 0), capture: 1}}));
    assert.deepEqual(grants(allocator), ['b capture']);
});

test('removing a job frees its spots', () => {
    const allocator = new SpotAllocator(1, 1);
    allocator.report(report('a', {}, {held: {...perPool(() => []), capture: ['a/1']}}));
    allocator.report(report('b', {capture: 1}));
    assert.deepEqual(grants(allocator), []);
    allocator.remove('a');
    assert.deepEqual(grants(allocator), ['b capture']);
});

test('a new queue ignores what a job received from the old one', () => {
    const allocator = new SpotAllocator(2, 5);
    allocator.report(report('a', {capture: 5}, {received: {...perPool(() => 0), capture: 40}, held: {...perPool(() => []), capture: ['a/41']}}));
    assert.deepEqual(grants(allocator), ['a capture']);
});

test('the state survives being saved', () => {
    const allocator = new SpotAllocator(2, 1);
    allocator.report(report('a', {capture: 5}));
    allocator.next();
    const restored = new SpotAllocator(2, 1, JSON.parse(JSON.stringify(allocator.state)));
    assert.equal(grants(restored).length, 1);
});
