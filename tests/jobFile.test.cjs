const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {after, test} = require('node:test');
const {checkJob, checkJobFile, InvalidJobError, readJobFile} = require('../src/jobs/jobFile');
const {defineJob, OUTPUT_PATH, script} = require('./helpers/jobs.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-job-file-test-'));
after(() => fs.rmSync(root, {recursive: true, force: true}));

function problemsOf(run) {
    try {
        run();
    } catch (err) {
        assert.ok(err instanceof InvalidJobError, err.stack);
        return err.problems;
    }
    return [];
}

const file = (overrides = {}) => ({format: 2, ...defineJob(overrides)});

test('a job file gives the same job again once it is saved and read', () => {
    const definition = defineJob({
        priority: 'high',
        tag: 'dedicated',
        frameTimeLimitMinutes: 90,
        scripts: {work: {pre: [script('a')]}, sequence: {post: [{...script('b'), args: ['mp4', '20']}]}, frame: {}},
    });
    const checked = checkJob(definition);
    const {scripts, ...settings} = definition;
    assert.deepEqual(checked, {
        ...settings,
        scripts: {work: {pre: [{path: 'a.sh'}]}, sequence: {post: [{path: 'b.sh', args: ['mp4', '20']}]}, frame: {}, files: {'a.sh': '', 'b.sh': ''}},
    });
    const saved = path.join(root, 'job.json');
    fs.writeFileSync(saved, JSON.stringify({format: 2, id: 'an-id', submittedAt: '2026-12-31T04:00:00.000Z', ...checked}));
    for (const {path: scriptPath} of [scripts.work.pre[0], scripts.sequence.post[0]]) fs.rmSync(scriptPath);
    assert.deepEqual(readJobFile(saved), checked, 'without the script files, and without the ID of the job that saved it');
    assert.deepEqual(checkJob(checked), checked);
});

test('a short job file gets the usual settings', () => {
    const {name, outputPath, seeds, width, height} = defineJob();
    const job = checkJobFile({
        format: 2,
        name,
        outputPath: `${outputPath}/`,
        seeds,
        width,
        height,
        renderer: {type: 'browser', url: 'https://art.test'},
        sequence: {frames: '0-1200', fps: 29.97},
    });
    assert.deepEqual(job, {
        name,
        priority: 'normal',
        tag: 'general',
        outputPath,
        seeds,
        sequence: {frames: '0-1200', fps: 29.97, padding: 4, perSeedDirectory: true},
        width,
        height,
        renderer: {type: 'browser', url: 'https://art.test', devicePixelRatio: 1},
    });
});

test('a job file can ask for random seeds', () => {
    const {seeds: _, ...rest} = file();
    const {seeds} = checkJobFile({...rest, randomSeeds: 5});
    assert.equal(new Set(seeds).size, 5);
    assert.ok(seeds.every(seed => /^[0-9a-f]{64}$/.test(seed)));
    assert.match(problemsOf(() => checkJobFile(file({randomSeeds: 5}))).join(), /not both/);
    assert.match(problemsOf(() => checkJobFile({...rest, randomSeeds: 0, width: 0})).join(), /whole number from 1 .*"width"/);
});

test('every mistake is listed at once, and each only once', () => {
    const mistakes = {
        ...file({
            name: ' ',
            priority: 'highest',
            outputPath: path.join(root, 'missing', 'job'),
            seeds: ['a', 'A', 'b/c', 1234, 'x'.repeat(201)],
            sequence: {frames: '9-2', fps: 0, padding: 'x', colour: 'red'},
            width: 1.5,
            height: '480',
            frameTimeLimitMinutes: 1440,
            renderer: {type: 'blender', url: 'art.test'},
            scripts: {work: {post: [{path: path.join(root, 'none.sh')}, {path: 'relative.sh'}, {args: [1]}]}, job: {}},
        }),
        poolSize: 50,
        maxRuns: 1,
    };
    const problems = problemsOf(() => checkJobFile(mistakes));
    const expected = [
        '"name" must be a text',
        '"priority" must be "urgent" or "high" or "normal" or "low"',
        '"width" must be a whole number, 1 or more',
        '"height" must be a whole number, 1 or more',
        '"frameTimeLimitMinutes" can be up to 1439',
        '"renderer.type" must be "browser"',
        '"renderer.url" must be a web address that starts with http:// or https://',
        'Seeds can have only letters, numbers and _, unlike "b/c"',
        'Seeds must be texts in quotes, unlike 1234',
        'A seed can have up to 200 characters',
        'Each seed can be used only once in a job, because its files would overwrite each other',
        '"sequence.frames": "9-2" is reversed. Use 2-9',
        '"sequence.fps" must be a number above zero',
        '"sequence.padding" must be a whole number, from 1 to 20',
        '"sequence.colour" is not a job setting',
        '"scripts.work.post[1].path" must be the full path of a .sh file',
        '"scripts.work.post[2].path" is missing',
        '"scripts.work.post[2].args" must be a list of texts, such as ["mp4", "20"]',
        '"scripts.job" is not a job setting',
        '"poolSize" is not a job setting. The pool size and the waits after a failure are the same for every job',
        '"maxRuns" is not a job setting. The pool size and the waits after a failure are the same for every job',
        `"outputPath" is in a folder that doesn't exist: ${path.join(root, 'missing')}`,
        `This script doesn't exist: ${path.join(root, 'none.sh')}`,
    ];
    assert.deepEqual([...problems].sort(), expected.sort());
});

test('a missing group or list is one problem, not one for each setting inside it', () => {
    const {renderer: _renderer, seeds: _seeds, ...rest} = defineJob();
    assert.deepEqual(problemsOf(() => checkJob(rest)).sort(), ['"renderer" is missing', '"seeds" is missing']);
    assert.deepEqual(
        problemsOf(() => checkJob([])),
        ['A job must be a JSON object'],
    );
    assert.deepEqual(
        problemsOf(() => checkJob({...defineJob(), seeds: []})),
        ['"seeds" must have at least one seed'],
    );
});

test('a job of either tag can allow almost a day for each frame', () => {
    for (const tag of ['general', 'dedicated']) {
        const {frameTimeLimitMinutes} = checkJob(defineJob({tag, frameTimeLimitMinutes: 1439}));
        assert.equal(frameTimeLimitMinutes, 1439);
        assert.equal(problemsOf(() => checkJob(defineJob({tag, frameTimeLimitMinutes: 1440}))).length, 1);
    }
    assert.equal(problemsOf(() => checkJob(defineJob({frameTimeLimitMinutes: 0}))).length, 1);
});

test('a job file from before tags still works', () => {
    const {tag, ...old} = defineJob();
    assert.equal(tag, 'general');
    assert.equal(checkJobFile({format: 1, ...old}).tag, 'general');
    assert.equal(checkJobFile({format: 1, ...old, captureType: 'capture'}).tag, 'general');
    assert.equal(checkJobFile({format: 1, ...old, captureType: 'captureHeavy'}).tag, 'dedicated');
    assert.deepEqual(
        problemsOf(() => checkJobFile({format: 1, ...old, captureType: 'huge'})),
        ['"tag" must be "general" or "dedicated"'],
    );
    assert.match(problemsOf(() => checkJobFile({format: 2, ...old, captureType: 'capture'})).join(), /"captureType" is not a job setting/);
});

test('jobs that are too large are refused', () => {
    const seeds = count => Array.from({length: count}, (_, i) => `s${i}`);
    const sequence = frames => ({frames, fps: 24});
    assert.match(problemsOf(() => checkJob(defineJob({seeds: seeds(2), sequence: sequence('1-500001')}))).join(), /up to 1000000 frames, not 1000002/);
    assert.match(problemsOf(() => checkJob(defineJob({seeds: seeds(2001), sequence: sequence('1')}))).join(), /up to 2000 sequences, not 2001/);
    assert.match(problemsOf(() => checkJob(defineJob({seeds: seeds(10_001), sequence: undefined}))).join(), /up to 10000 seeds, not 10001/);
    assert.deepEqual(
        problemsOf(() => checkJob(defineJob({seeds: seeds(2000), sequence: sequence('1-500')}))),
        [],
    );
});

test('frames in overlapping ranges count once, however many ranges there are', () => {
    const problems = frames => problemsOf(() => checkJob(defineJob({sequence: {frames, fps: 24}})));
    assert.deepEqual(problems('0-999999,5,0-999999'), []);
    assert.match(problems('0-999999,1000000').join(), /not 1000001/);
    assert.deepEqual(problems(Array.from({length: 200_000}, (_, i) => i).join()), []);
});

test('the longest file name a job can ask for fits on a drive', t => {
    const {seeds, sequence} = checkJob(defineJob({seeds: ['x'.repeat(200)], sequence: {frames: '1', fps: 24, padding: 20}}));
    const name = path.join(root, `${seeds[0]}.${'1'.padStart(sequence.padding, '0')}.png`);
    fs.writeFileSync(name, '');
    t.after(() => fs.rmSync(name));
});

test('folders that cannot be read are listed with the other problems', t => {
    if (process.getuid() === 0) return t.skip('root can read everything');
    const locked = path.join(root, 'locked');
    fs.mkdirSync(locked, {mode: 0o000});
    t.after(() => fs.chmodSync(locked, 0o700));
    const long = `/${'x'.repeat(300)}`;
    const scripts = {work: {pre: [{path: path.join(locked, 'a.sh')}]}};
    const problems = outputPath => problemsOf(() => checkJob(defineJob({outputPath, scripts, width: 0}))).join('\n');
    assert.match(problems(path.join(locked, 'job')), /^"width".*\n"outputPath" can't be read: EACCES.*\nThis script can't be read: EACCES/);
    assert.match(problems(long), /"outputPath" can't be read: ENAMETOOLONG/);
});

test('artwork settings in the address must be valid JSON', () => {
    const renderer = url => ({renderer: {type: 'browser', url}});
    assert.match(problemsOf(() => checkJob(defineJob(renderer('https://art.test/?config={oops')))).join(), /"config" value that is not valid JSON/);
    assert.deepEqual(
        problemsOf(() => checkJob(defineJob(renderer(`https://art.test/?config=${encodeURIComponent('{"a":1}')}`)))),
        [],
    );
});

test('an output folder may exist already, but may not be a file', () => {
    assert.deepEqual(
        problemsOf(() => checkJob(defineJob({outputPath: root}))),
        [],
    );
    assert.equal(fs.existsSync(OUTPUT_PATH), false, 'checking a job creates nothing');
    const blocked = path.join(root, 'blocked');
    fs.writeFileSync(blocked, '');
    assert.deepEqual(
        problemsOf(() => checkJob(defineJob({outputPath: blocked}))),
        [`"outputPath" is a file: ${blocked}`],
    );
});

test('files that are not job files, or are from a newer version, are refused clearly', () => {
    const write = text => {
        const target = path.join(root, 'bad.json');
        fs.writeFileSync(target, text);
        return target;
    };
    assert.match(problemsOf(() => readJobFile(path.join(root, 'nowhere.json'))).join(), /Could not read .*nowhere\.json/);
    assert.match(problemsOf(() => readJobFile(write('{oops'))).join(), /not valid JSON/);
    assert.deepEqual(
        problemsOf(() => readJobFile(write('[]'))),
        ['A job file must be a JSON object'],
    );
    assert.deepEqual(
        problemsOf(() => readJobFile(write(JSON.stringify(defineJob({width: 0}))))),
        ['"format" must be 2', '"width" must be a whole number, 1 or more'],
    );
    assert.match(problemsOf(() => readJobFile(write(JSON.stringify({...file(), format: 3})))).join(), /format 3 is newer than this Orchestrator understands/);
});

test('a job can bring its own files, from a commit or a folder', () => {
    const renderer = settings => ({renderer: {type: 'browser', devicePixelRatio: 1, ...settings}});
    const check = settings => checkJob(defineJob(renderer(settings))).renderer;
    const commit = {repo: 'https://github.com/owner/artwork', ref: 'v1.2.0'};
    assert.deepEqual(check({commit}), {type: 'browser', devicePixelRatio: 1, commit, page: '/'});
    const full = {...commit, build: 'npm ci && npm run build', folder: 'dist'};
    const page = `/art/index.html?samples=8&config=${encodeURIComponent('{"a":1}')}#top`;
    assert.deepEqual(check({commit: full, page}), {type: 'browser', devicePixelRatio: 1, commit: full, page});
    for (const repo of ['git@github.com:owner/artwork.git', 'ssh://git@github.com/owner/artwork', '/Users/me/artwork'])
        assert.equal(check({commit: {...commit, repo}}).commit.repo, repo);

    // Paths in a job file start from its own folder.
    fs.mkdirSync(path.join(root, 'site'));
    const read = settings => checkJobFile(file(renderer(settings)), root).renderer;
    assert.equal(read({folder: 'site'}).folder, path.join(root, 'site'));
    assert.equal(read({commit: {...commit, repo: './artwork'}}).commit.repo, path.join(root, 'artwork'));
});

test('everything wrong with the files a job brings along is listed', () => {
    const problems = settings => problemsOf(() => checkJob(defineJob({renderer: {type: 'browser', ...settings}})));
    const commit = {repo: 'https://github.com/owner/artwork', ref: 'main'};
    assert.deepEqual(problems({}), ['"renderer" needs a "url", a "commit" or a "folder"']);
    assert.deepEqual(problems({url: 'https://art.test', commit}), ['"renderer" can have only one of "url" and "commit"']);
    assert.match(problems({url: 'https://art.test', page: '/'}).join(), /^"renderer\.page" goes with a "commit" or a "folder"/);
    for (const page of ['index.html', '//art.test/', '/\\art.test/', 'https://art.test/'])
        assert.match(problems({commit, page}).join(), /"renderer\.page" must start with one \//, page);
    assert.match(problems({commit, page: '/?config={oops'}).join(), /"renderer\.page" has a "config" value that is not valid JSON/);
    assert.deepEqual(problems({commit: {repo: 'https://me:secret@github.com/owner/artwork', ref: 'a b', folder: '../other', branch: 'main'}}), [
        '"renderer.commit.branch" is not a job setting',
        '"renderer.commit.repo" can\'t have a user name or password in it, because the job file would show them',
        '"renderer.commit.ref" must be a tag, a branch or a full commit hash',
        '"renderer.commit.folder" must be a folder in the repo, such as "dist"',
    ]);
    for (const text of ['--upload-pack=touch', '-b'])
        assert.equal(problems({commit: {repo: text, ref: text}}).length, 2, 'nothing can pass as an option for Git');
    assert.deepEqual(problems({folder: '/nowhere/at/all'}), [`"renderer.folder" doesn't exist, or isn't a folder: /nowhere/at/all`]);
    assert.deepEqual(problems({folder: 'site'}), ['"renderer.folder" must be a full path that starts with /']);
});
