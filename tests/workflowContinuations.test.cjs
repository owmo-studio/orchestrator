const assert = require('node:assert/strict');
const {test} = require('node:test');
const {Context} = require('@temporalio/activity');
const {getArrayOfHashes} = require('../src/activities/getArrayOfHashes');

const itemCount = 9999;
const job = {uuid: 'continuation-regression', url: 'https://art.test', width: 640, height: 480, devicePixelRatio: 1, outputRootPath: '.', timeout: 10000};

class ContinueAsNew {
    constructor(params) {
        this.params = params;
    }
}

function loadWorkflowHarness() {
    let workflows;
    let continuedFromExecutionRunId;
    const captures = [];
    const continuations = [];
    const childIds = new Set();
    const activities = {
        getArrayOfHashes,
        async snapshotCanvasArchiveDownloads(params) {
            assert.ok(captures.length < itemCount, 'workflow scheduled more than 9,999 captures');
            captures.push(params);
        },
    };

    async function run(name, params, previousRunId) {
        for (;;) {
            continuedFromExecutionRunId = previousRunId;
            const countBeforeRun = captures.length;
            try {
                return await workflows[name](params);
            } catch (err) {
                if (!(err instanceof ContinueAsNew)) throw err;
                assert.ok(captures.length > countBeforeRun, `${name} continued without scheduling a capture`);
                continuations.push(name);
                params = err.params;
                previousRunId = 'previous-run';
            }
        }
    }

    // The workflows bind their activity proxies at import time. Substitute the SDK
    // only while loading them in this test file's isolated Node process.
    const sdk = require('@temporalio/workflow');
    const sdkModule = require.cache[require.resolve('@temporalio/workflow')];
    sdkModule.exports = {
        proxyActivities: () => activities,
        workflowInfo: () => ({continuedFromExecutionRunId}),
        async continueAsNew(params) {
            throw new ContinueAsNew(structuredClone(params));
        },
        async executeChild(name, {args, workflowId}) {
            assert.ok(!childIds.has(workflowId), `duplicate child workflow ID: ${workflowId}`);
            childIds.add(workflowId);
            return run(name, structuredClone(args[0]));
        },
    };
    try {
        workflows = require('../src/workflows');
    } finally {
        sdkModule.exports = sdk;
    }

    return async (name, params, previousRunId) => {
        captures.length = 0;
        continuations.length = 0;
        childIds.clear();
        await run(name, params, previousRunId);
        return {captures, continuations};
    };
}

function assertScheduledOnce(actual, expected) {
    assert.equal(actual.length, itemCount);
    const missing = new Set(expected);
    assert.equal(missing.size, itemCount);
    for (const item of actual) {
        assert.ok(missing.delete(item), `duplicate or unexpected capture: ${item}`);
    }
    assert.equal(missing.size, 0);
}

test('workflow scheduling across continuations', async t => {
    const run = loadWorkflowHarness();
    t.mock.method(Context, 'current', () => ({log: {info() {}}}));

    await t.test('exploration schedules each of the 9,999 deterministic seeds exactly once', async () => {
        const {hashes} = await getArrayOfHashes({uuid: job.uuid, count: itemCount, seedFormat: 'hex'});
        assert.ok(hashes.every(seed => /^[0-9a-f]{64}$/.test(seed)));
        const {captures, continuations} = await run('exploreFrames', {...job, count: itemCount});
        assert.ok(continuations.includes('renderFrames'), 'the child render workflow must cross a continuation boundary');
        assertScheduledOnce(
            captures.map(capture => capture.seed),
            hashes,
        );
    });

    await t.test('pre-upgrade activity retries and continuations keep the original prefix', async () => {
        const count = 2;
        const offset = 100;
        const {hashes} = await getArrayOfHashes({uuid: job.uuid, count, offset});
        const current = await getArrayOfHashes({uuid: job.uuid, count, offset, seedFormat: 'hex'});
        assert.deepEqual(
            hashes,
            current.hashes.map(seed => '0x' + seed),
        );
        for (const name of ['renderFrames', 'renderSequences']) {
            const {captures} = await run(
                name,
                {
                    ...job,
                    seedCount: count,
                    seedOffset: offset,
                    skipWorkPre: true,
                    sequence: {ranges: [{start: 1, end: 1}], fps: 24, padding: 4},
                },
                'previous-run',
            );
            assert.deepEqual(
                captures.map(capture => capture.seed),
                hashes,
            );
        }
    });

    await t.test('a sequence schedules each frame from 1 through 9,999 exactly once', async () => {
        const {captures, continuations} = await run('renderSequences', {
            ...job,
            seeds: ['0x001'],
            sequence: {ranges: [{start: 1, end: itemCount}], fps: 24, padding: 4},
            perSeedDirectory: false,
        });
        assert.ok(captures.every(capture => capture.seed === '0x001'));
        assert.ok(continuations.includes('renderSegment'), 'the segment workflow must cross a continuation boundary');
        assertScheduledOnce(
            captures.map(capture => capture.frame.index),
            Array.from({length: itemCount}, (_, i) => i + 1),
        );
    });
});
