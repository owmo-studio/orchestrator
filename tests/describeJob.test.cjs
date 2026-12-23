const assert = require('node:assert/strict');
const {test} = require('node:test');
const {describeJob} = require('../src/clients/describeJob');
const {defineJob} = require('./helpers/jobs.cjs');

const SCRIPTS = {
    name: 'Upload',
    work: {post: [{path: '/scripts/upload.sh', args: ['mp4', '20']}]},
    sequence: {pre: [{path: '/scripts/a.sh'}, {path: '/scripts/b.sh'}]},
};

test('shows every setting of a job, with its environment first', () => {
    const job = defineJob({
        name: 'blue study',
        tag: 'dedicated',
        outputPath: '/Volumes/Renders/blue',
        seeds: ['a', 'b'],
        sequence: {frames: '0-99', fps: 30, padding: 4, perSeedDirectory: true},
        frameTimeLimitMinutes: 30,
        scripts: SCRIPTS,
    });
    assert.equal(
        describeJob(job, 'production', 'my-server.local:7233'),
        `  Environment  Production, my-server.local:7233
  Name         blue study
  Priority     Normal
  Tag          Dedicated
  URL          https://art.test
  Size         640 × 480 px, pixel ratio 1
  Frames       0-99 at 30 fps, with 4-digit numbers
               2 sequences, 200 frames in total
  Seeds        a, b
  Time limit   30 minutes per frame
  Scripts      Upload
               Before each sequence: a.sh, b.sh
               After the job: upload.sh mp4 20
  Output       /Volumes/Renders/blue
               Each seed in its own folder`,
    );
});

test('shows stills without the settings that only sequences have, and shortens a long list of seeds', () => {
    const seeds = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const text = describeJob(defineJob({seeds, sequence: undefined, scripts: {name: 'Folders', sequence: SCRIPTS.sequence}}), 'test', 'localhost:7234');
    assert.match(text, /Environment {2}Test, localhost:7234/);
    assert.match(text, /Frames {7}7 stills, one per seed\n {2}Seeds {8}a, b, c, d, e and 2 more\n {2}Scripts {6}None\n/);
    assert.doesNotMatch(text, /Time limit|own folder/);
});
