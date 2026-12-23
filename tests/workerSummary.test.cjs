const assert = require('node:assert/strict');
const {test} = require('node:test');
const {VERSION} = require('../src/common/version');
const {WorkerLogger} = require('../src/workers/logger');
const {describeWorker, getWorkerTitle, parseCodeState} = require('../src/workers/summary');

const describe = overrides =>
    describeWorker({
        title: 'Production worker: Dedicated',
        environment: 'production',
        profile: {execute: ['dedicated', 'general'], script: 2},
        server: 'my-server.local:7233',
        outputRoot: '/Volumes/Renders',
        code: {branch: 'main', isChanged: false},
        ...overrides,
    });

test('a worker shows its environment, server, output folder and limits', () => {
    assert.equal(getWorkerTitle('production', 'Dedicated'), 'Production worker: Dedicated');
    assert.equal(getWorkerTitle('test', 'default'), 'Test worker: default');
    assert.equal(
        describe(),
        `Production worker: Dedicated
  Server   my-server.local:7233
  Output   /Volumes/Renders
  Runs     1 dedicated or general task and 2 scripts at a time
  Version  ${VERSION}`,
    );
    assert.match(describe({profile: {execute: ['general'], script: 0}}), /Runs {5}1 general task at a time/);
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

test("hides Temporal's routine messages, and shows its warnings on one line and its errors in full", t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const printError = t.mock.fn();
    const logger = new WorkerLogger(printError);
    logger.info('Worker state changed', {sdkComponent: 'worker'});
    logger.warn('No workflows registered, not polling for workflow tasks', {sdkComponent: 'worker'});
    // The task has shown this already.
    logger.warn('Activity failed', {activityType: 'executeScript', error: new Error('exit 1')});
    assert.equal(warn.mock.callCount() + printError.mock.callCount(), 0);

    logger.warn('Activity failed', {activityType: 'listOpenJobs', taskToken: 'long', error: new Error('no answer')});
    logger.warn('A job ended without telling the queue', {jobId: 'a', error: 'Error: gone'});
    logger.warn('Something else', {taskToken: 'long'});
    assert.deepEqual(
        warn.mock.calls.map(({arguments: [line]}) => line.replace(/^\d\d:\d\d:\d\d {2}/, '')),
        ['Warning: Activity failed: no answer', 'Warning: A job ended without telling the queue: Error: gone', 'Warning: Something else'],
    );
    logger.error('Worker failed', {error: new Error('broken')});
    assert.equal(printError.mock.calls[0].arguments[0].message, 'Worker failed');
});
