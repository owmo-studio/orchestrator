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
    allocator.report(report('newer', {'execute-general': 5}, {submittedAt: '2030-01-02T00:00:00.000Z'}));
    allocator.report(report('low', {'execute-general': 5}, {priority: 'low', submittedAt: '2029-01-01T00:00:00.000Z'}));
    allocator.report(report('older', {'execute-general': 3}));
    allocator.report(report('high', {'execute-general': 1}, {priority: 'high', submittedAt: '2030-01-03T00:00:00.000Z'}));
    allocator.report(report('urgent', {'execute-general': 1}, {priority: 'urgent', submittedAt: '2030-01-04T00:00:00.000Z'}));
    assert.deepEqual(grants(allocator), [
        'urgent execute-general',
        'high execute-general',
        'older execute-general',
        'older execute-general',
        'older execute-general',
        'newer execute-general',
        'newer execute-general',
    ]);
});

test('a full pool does not hold up the others', () => {
    const allocator = new SpotAllocator(2, 1);
    allocator.report(report('a', {'execute-dedicated': 9}));
    allocator.report(report('b', {'execute-general': 1, script: 1}));
    assert.deepEqual(grants(allocator).sort(), ['a execute-dedicated', 'a execute-dedicated', 'b execute-general', 'b script']);
});

test('a spot counts from when it is sent until its task ends', () => {
    const allocator = new SpotAllocator(2, 1);
    allocator.report(report('a', {'execute-general': 5}));
    assert.equal(grants(allocator).length, 2);
    // The job reports before it has received the second spot.
    allocator.report(
        report('a', {'execute-general': 4}, {received: {...perPool(() => 0), 'execute-general': 1}, held: {...perPool(() => []), 'execute-general': ['a/1']}}),
    );
    assert.deepEqual(grants(allocator), []);
    // One task ended, and a repeated report changes nothing.
    const later = report(
        'a',
        {'execute-general': 3},
        {received: {...perPool(() => 0), 'execute-general': 2}, held: {...perPool(() => []), 'execute-general': ['a/2']}},
    );
    allocator.report(later);
    allocator.report(later);
    assert.deepEqual(grants(allocator), ['a execute-general']);
});

test('a job gives back a spot it received and did not use', () => {
    const allocator = new SpotAllocator(1, 1);
    allocator.report(report('a', {'execute-general': 1}));
    allocator.report(report('b', {'execute-general': 1}));
    assert.deepEqual(grants(allocator), ['a execute-general']);
    allocator.report(report('a', {}, {received: {...perPool(() => 0), 'execute-general': 1}}));
    assert.deepEqual(grants(allocator), ['b execute-general']);
});

test('removing a job frees its spots', () => {
    const allocator = new SpotAllocator(1, 1);
    allocator.report(report('a', {}, {held: {...perPool(() => []), 'execute-general': ['a/1']}}));
    allocator.report(report('b', {'execute-general': 1}));
    assert.deepEqual(grants(allocator), []);
    allocator.remove('a');
    assert.deepEqual(grants(allocator), ['b execute-general']);
});

test('a new queue ignores what a job received from the old one', () => {
    const allocator = new SpotAllocator(2, 5);
    allocator.report(
        report(
            'a',
            {'execute-general': 5},
            {received: {...perPool(() => 0), 'execute-general': 40}, held: {...perPool(() => []), 'execute-general': ['a/41']}},
        ),
    );
    assert.deepEqual(grants(allocator), ['a execute-general']);
});

test('the state survives being saved', () => {
    const allocator = new SpotAllocator(2, 1);
    allocator.report(report('a', {'execute-general': 5}));
    allocator.next();
    const restored = new SpotAllocator(2, 1, JSON.parse(JSON.stringify(allocator.state)));
    assert.equal(grants(restored).length, 1);
});
