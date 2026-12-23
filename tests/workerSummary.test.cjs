const assert = require('node:assert/strict');
const {mock, test} = require('node:test');
const {VERSION} = require('../src/common/version');
const {WorkerLogger} = require('../src/workers/logger');
const {describeWorker, getWorkerTitle, parseCodeState} = require('../src/workers/summary');

const describe = overrides =>
    describeWorker({
        title: 'Production worker: HeavyGPU',
        environment: 'production',
        profile: {capture: 0, captureHeavy: 1, script: 0},
        server: 'my-server.local:7233',
        outputRoot: '/Volumes/Renders',
        code: {branch: 'main', isChanged: false},
        ...overrides,
    });

test('a worker shows its environment, server, output folder and limits', () => {
    assert.equal(getWorkerTitle('production', 'HeavyGPU'), 'Production worker: HeavyGPU');
    assert.equal(getWorkerTitle('test', 'default'), 'Test worker: default');
    assert.equal(
        describe(),
        `Production worker: HeavyGPU
  Server   my-server.local:7233
  Output   /Volumes/Renders
  Runs     1 heavy capture at a time
  Version  ${VERSION}`,
    );
    assert.match(describe({profile: {capture: 1, captureHeavy: 0, script: 2}}), /Runs {5}1 capture and 2 scripts at a time/);
    assert.match(describe({server: undefined, outputRoot: undefined}), /Server {3}Not set\n {2}Output {3}Not set/);
});

test('a production worker warns about code that is not released, and a test worker does not', () => {
    const changed = {branch: 'main', isChanged: true};
    const onBranch = {branch: 'feat/blue', isChanged: true};
    assert.match(describe({code: changed}), /Warning: this code has uncommitted changes$/);
    assert.match(describe({code: onBranch}), /Warning: this code is from the branch feat\/blue, with uncommitted changes$/);
    assert.match(describe({code: {...onBranch, isChanged: false}}), /Warning: this code is from the branch feat\/blue$/);
    assert.doesNotMatch(describe({environment: 'test', code: onBranch}), /Warning/);
    // Such as a copy without its git history, or with no branch checked out.
    for (const code of [undefined, {isChanged: false}]) assert.doesNotMatch(describe({code}), /Warning/);
});

test('reads the branch and changes from git', () => {
    assert.deepEqual(parseCodeState('## main...origin/main [behind 2]\n'), {branch: 'main', isChanged: false});
    assert.deepEqual(parseCodeState('## feat/blue\n M src/a.ts\n'), {branch: 'feat/blue', isChanged: true});
    assert.deepEqual(parseCodeState('## HEAD (no branch)\n'), {branch: undefined, isChanged: false});
});

test("hides Temporal's routine messages, and keeps its warnings and everything tasks log", () => {
    const print = mock.fn();
    const logger = new WorkerLogger('INFO', print);
    logger.info('Worker state changed', {sdkComponent: 'worker'});
    logger.warn('No workflows registered, not polling for workflow tasks', {sdkComponent: 'worker'});
    assert.equal(print.mock.callCount(), 0);
    logger.info('a.png::done', {sdkComponent: 'activity'});
    logger.warn('Activity failed', {sdkComponent: 'worker'});
    logger.error('Worker failed', {sdkComponent: 'worker'});
    logger.info('No labels');
    assert.deepEqual(
        print.mock.calls.map(({arguments: [entry]}) => entry.message),
        ['a.png::done', 'Activity failed', 'Worker failed', 'No labels'],
    );
});
