const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {WorkerRun} = require('../src/workers/workerRun');
const {makeDrive} = require('./helpers/fakeDrive.cjs');
const {isRunning, until} = require('./helpers/until.cjs');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-worker-test-'));
    const [runsPath, outputPath] = ['runs', 'output'].map(name => path.join(root, name));
    fs.mkdirSync(outputPath);
    const pids = [];
    t.after(() => {
        for (const pid of pids) if (isRunning(pid)) process.kill(pid, 'SIGKILL');
        fs.rmSync(root, {recursive: true, force: true});
    });
    async function startWorker(withChrome = '', drive) {
        const child = spawn(
            process.execPath,
            ['--require', 'ts-node/register', path.join(__dirname, 'helpers/crashedWorker.cjs'), runsPath, drive?.path ?? outputPath, withChrome],
            {
                stdio: ['ignore', 'pipe', 'inherit'],
                env: {...process.env, ...drive?.env, ...(drive && {NODE_OPTIONS: `--require ${path.join(__dirname, 'helpers/fakeDrive.cjs')}`})},
            },
        );
        const state = JSON.parse(await new Promise(resolve => child.stdout.once('data', resolve)));
        pids.push(child.pid, state.scriptPid, state.scriptChild, state.leftoverPid, ...(state.chromePid ? [state.chromePid] : []));
        async function crash() {
            const exited = new Promise(resolve => child.once('exit', resolve));
            child.kill('SIGKILL');
            await exited;
        }
        return {...state, crash};
    }
    return {outputPath, pids, runsPath, startWorker};
}

test("a new worker clears up after one that crashed, and leaves a running worker's work alone", async t => {
    t.mock.method(console, 'log', () => {});
    const f = fixture(t);
    const [crashed, running] = await Promise.all([f.startWorker('chrome'), f.startWorker()]);
    fs.mkdirSync(path.join(f.outputPath, '.capture-from-elsewhere'));
    await crashed.crash();
    assert.ok(isRunning(crashed.chromePid) && isRunning(crashed.scriptChild), 'the crash leaves its processes running');

    const run = await WorkerRun.start(f.runsPath);
    await until(() => ![crashed.chromePid, crashed.scriptPid, crashed.scriptChild, crashed.leftoverPid].some(isRunning));
    assert.equal(fs.existsSync(crashed.runPath), false);
    assert.equal(fs.existsSync(crashed.partialPath), false);

    assert.ok([running.scriptPid, running.scriptChild, running.leftoverPid].every(isRunning));
    assert.ok(fs.existsSync(running.capturePath));
    assert.deepEqual(fs.readdirSync(f.outputPath).sort(), ['.capture-from-elsewhere', path.basename(running.partialPath)].sort());
    assert.deepEqual(fs.readdirSync(f.runsPath).sort(), [run.path, running.runPath].map(p => path.basename(p)).sort());
});

test('an unfinished copy on a missing drive is removed once the drive is back', async t => {
    t.mock.method(console, 'log', () => {});
    const f = fixture(t);
    const drive = makeDrive(t);
    const crashed = await f.startWorker('', drive);
    await crashed.crash();
    drive.install();
    drive.set('gone');
    await WorkerRun.start(f.runsPath);
    assert.deepEqual(fs.readdirSync(crashed.runPath).sort(), ['partial', 'worker.json'], 'only the record is kept');
    drive.set('on');
    assert.equal(fs.readdirSync(drive.files).length, 1);
    await WorkerRun.start(f.runsPath);
    assert.deepEqual(fs.readdirSync(drive.files), []);
    assert.equal(fs.existsSync(crashed.runPath), false);
});

test('an unfinished copy in a folder that was deleted is forgotten', async t => {
    t.mock.method(console, 'log', () => {});
    const f = fixture(t);
    const crashed = await f.startWorker();
    await crashed.crash();
    fs.rmSync(f.outputPath, {recursive: true});
    await WorkerRun.start(f.runsPath);
    assert.equal(fs.existsSync(crashed.runPath), false);
});

test('a later process that was given the same ID as a crashed script is left alone', async t => {
    t.mock.method(console, 'log', () => {});
    const f = fixture(t);
    const crashed = await f.startWorker();
    await crashed.crash();
    fs.writeFileSync(path.join(crashed.runPath, 'script', String(crashed.scriptPid)), new Date(Date.now() - 60000).toISOString());
    await WorkerRun.start(f.runsPath);
    assert.ok(isRunning(crashed.scriptPid));
});

test("another program's leftovers are left alone when their group has the ID of a crashed script", async t => {
    t.mock.method(console, 'log', () => {});
    const f = fixture(t);
    const crashed = await f.startWorker();
    await crashed.crash();
    const other = spawn('bash', ['-c', `"${process.execPath}" -e 'setTimeout(() => {}, 60000)' > /dev/null & echo $!`], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = new Promise(resolve => other.once('exit', resolve));
    const childPid = Number(await new Promise(resolve => other.stdout.once('data', resolve)));
    f.pids.push(childPid);
    await exited;
    fs.writeFileSync(path.join(crashed.runPath, 'script', String(other.pid)), new Date(Date.now() - 60000).toISOString());
    await WorkerRun.start(f.runsPath);
    assert.ok(isRunning(childPid));
});

test('an unfinished copy is removed by a later worker when its drive goes away during the copy', async t => {
    t.mock.method(console, 'log', () => {});
    const f = fixture(t);
    const drive = makeDrive(t);
    drive.install();
    const run = await WorkerRun.start(f.runsPath);
    const partialPath = run.trackPartialFile(drive.path);
    await fs.promises.writeFile(partialPath, 'half a frame');
    drive.set('gone');
    await run.removePartialFile(partialPath);
    run.remove();
    drive.set('on');
    assert.equal(fs.readdirSync(drive.files).length, 1);
    // The worker that made it has ended by the time the next one starts.
    const recordPath = path.join(run.path, 'worker.json');
    fs.writeFileSync(recordPath, JSON.stringify({...JSON.parse(fs.readFileSync(recordPath, 'utf8')), startedAt: 'earlier'}));
    await WorkerRun.start(f.runsPath);
    assert.deepEqual(fs.readdirSync(drive.files), []);
    assert.equal(fs.existsSync(run.path), false);
});

test("a running worker's files look recently used, so macOS doesn't clear them", async t => {
    const f = fixture(t);
    const run = await WorkerRun.start(f.runsPath);
    const files = [path.join(run.path, 'worker.json'), path.join(run.makeCaptureDirectory(), 'capture.png')];
    fs.writeFileSync(files[1], 'a finished frame');
    for (const file of files) fs.utimesSync(file, 0, 0);
    run.touch();
    for (const file of files) assert.ok(Date.now() - fs.statSync(file).mtimeMs < 60_000);
});
