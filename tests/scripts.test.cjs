const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {checkJob, InvalidJobError, readJobFile} = require('../src/jobs/jobFile');
const {listScriptSets, readScriptSet} = require('../src/jobs/scripts');
const {defineJob} = require('./helpers/jobs.cjs');

// A scripts folder, from file names to their contents.
function scriptsFolder(t, files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-scripts-test-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    }
    return root;
}

function problemsOf(run) {
    try {
        run();
    } catch (err) {
        assert.ok(err instanceof InvalidJobError, err.stack);
        return err.problems;
    }
    return [];
}

test('sets are listed by name, and hold the text of their scripts', t => {
    const encode = {path: '../scripts/encode.sh', args: ['mp4']};
    const root = scriptsFolder(t, {
        'scripts/encode.sh': 'ffmpeg "$1"\n',
        'configurations/b.json': {name: 'Video', description: 'Encodes each sequence', sequence: {post: [encode, encode]}},
        'configurations/a.json': {name: 'Zip', work: {}},
        'configurations/unnamed.json': {frame: {}},
        'configurations/notes.txt': 'not a set',
    });
    const sets = listScriptSets(root);
    assert.deepEqual(
        sets.map(({name, description, problems}) => [name, description, problems]),
        [
            ['unnamed.json', '', []],
            ['Video', 'Encodes each sequence', []],
            ['Zip', '', []],
        ],
    );
    const packed = {path: 'encode.sh', args: ['mp4']};
    assert.deepEqual(sets[1].scripts, {
        name: 'Video',
        description: 'Encodes each sequence',
        sequence: {post: [packed, packed]},
        files: {'encode.sh': 'ffmpeg "$1"\n'},
    });
    // A job that uses it needs no files.
    fs.rmSync(root, {recursive: true});
    assert.deepEqual(checkJob(defineJob({scripts: sets[1].scripts})).scripts, sets[1].scripts);
});

test('a set that cannot be used says why, and the others still can', t => {
    const root = scriptsFolder(t, {
        'scripts/ok.sh': '',
        'configurations/a.json': '{oops',
        'configurations/b.json': {name: 'Missing', work: {pre: [{path: '../scripts/none.sh'}, {path: '../scripts/none.sh'}, {path: 'ok.txt'}]}},
        'configurations/c.json': {name: 'Works', work: {pre: [{path: '../scripts/ok.sh'}]}},
    });
    const [broken, missing, works] = listScriptSets(root);
    assert.match(broken.problems.join(), /^Could not read this file: /);
    assert.deepEqual(missing.problems, [
        '"scripts.work.pre[2].path" must be the path of a .sh file',
        `This script doesn't exist: ${path.join(root, 'scripts/none.sh')}`,
    ]);
    assert.deepEqual(works.problems, []);
    assert.throws(() => listScriptSets(path.join(root, 'scripts')), {code: 'ENOENT'});
});

test('the scripts of a job file can start from its own folder', t => {
    const root = scriptsFolder(t, {'x/a.sh': 'echo a\n', 'job.json': {format: 2, ...defineJob({scripts: {work: {pre: [{path: 'x/a.sh'}]}}})}});
    assert.deepEqual(readJobFile(path.relative(process.cwd(), path.join(root, 'job.json'))).scripts, {
        work: {pre: [{path: 'a.sh'}]},
        files: {'a.sh': 'echo a\n'},
    });
});

test('scripts that would not work on another machine are refused', t => {
    const root = scriptsFolder(t, {
        'x/same.sh': 'echo 1',
        'y/same.sh': 'echo 2',
        'z/same.sh': 'echo 1',
        'source.sh': 'source "$(dirname "${BASH_SOURCE[0]}")/setup.sh"',
        'dirname.sh': 'cd "$(dirname "$0")"',
        'large.sh': '#'.repeat(100_001),
    });
    const problems = (...names) => problemsOf(() => checkJob(defineJob({scripts: {work: {pre: names.map(name => ({path: path.join(root, name)}))}}})));
    assert.deepEqual(problems('x/same.sh', 'y/same.sh'), ['Two different scripts are called same.sh. Give one of them another name']);
    assert.deepEqual(problems('x/same.sh', 'z/same.sh'), []);
    for (const name of ['source.sh', 'dirname.sh']) assert.match(problems(name).join(), new RegExp(`^${name} uses files from its own folder, .*in one file$`));
    assert.deepEqual(problems('large.sh'), ['The scripts of a job can be up to 100 KB together, not 101 KB']);
});

test('a broken copy of a script in a job file is one problem', () => {
    const scripts = files => ({scripts: {work: {pre: [{path: 'a.sh'}]}, files}});
    assert.deepEqual(
        problemsOf(() => checkJob(defineJob(scripts({'a.sh': 1})))),
        ['"scripts.files" must be a group of texts in { }', '"scripts.work.pre[0].path" must be the full path of a .sh file'],
    );
    assert.deepEqual(
        problemsOf(() => checkJob(defineJob(scripts({'a.sh': ''})))),
        [],
    );
});

test('a set can be read from any path', t => {
    const root = scriptsFolder(t, {'set.json': {frame: {post: [{path: 'a.sh'}]}}, 'a.sh': ''});
    assert.deepEqual(readScriptSet(path.join(root, 'set.json')).problems, []);
    assert.match(readScriptSet(path.join(root, 'none.json')).problems.join(), /^Could not read this file: ENOENT/);
});
