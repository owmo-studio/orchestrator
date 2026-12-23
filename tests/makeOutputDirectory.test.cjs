const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {after, test} = require('node:test');
const {MockActivityEnvironment} = require('@temporalio/testing');
const {makeOutputDirectory} = require('../src/activities/makeOutputDirectory');
const {ORIGIN} = require('./helpers/jobs.cjs');
const {defineJob} = require('./helpers/jobs.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-folder-test-'));
after(() => fs.rmSync(root, {recursive: true, force: true}));
const make = params => new MockActivityEnvironment().run(makeOutputDirectory, params, ORIGIN);

test('the folder is created with its job file, and can be made again', async () => {
    const directory = path.join(root, 'job');
    const jobFile = {format: 2, ...defineJob()};
    await make({path: directory, jobFile});
    fs.writeFileSync(path.join(directory, 'a.png'), 'kept');
    await make({path: directory, jobFile: {...jobFile, name: 'again'}});
    assert.deepEqual(fs.readdirSync(directory).sort(), ['a.png', 'job.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'job.json'), 'utf8')), {...jobFile, name: 'again'});
});

test('a missing parent is never created, because it could be a drive that is not connected', async () => {
    const drive = path.join(root, 'drive');
    await assert.rejects(make({path: path.join(drive, 'job')}), /Output path unavailable: .*drive does not exist/);
    assert.equal(fs.existsSync(drive), false);
});

test('a file in the way is reported', async () => {
    const blocked = path.join(root, 'blocked');
    fs.writeFileSync(blocked, '');
    await assert.rejects(make({path: blocked}), /is not a directory/);
});
