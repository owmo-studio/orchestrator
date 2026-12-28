// Frames from files that came with their job, in a real Chrome.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {MockActivityEnvironment} = require('@temporalio/testing');
const JSZip = require('jszip');
const {snapshotCanvasArchiveDownloads} = require('../src/activities/snapshotCanvasArchiveDownloads');
const {removeUnusedPayloads} = require('../src/capture/payloads');
const {getPayloadPath} = require('../src/common/payloads');
const {packPayload} = require('../src/jobs/payload');
const {WorkerRun} = require('../src/workers/workerRun');
const {writeArtwork} = require('./helpers/artwork.cjs');
const {defineJob, ORIGIN} = require('./helpers/jobs.cjs');

const listCopies = () => fs.readdirSync(WorkerRun.current.path).filter(name => name.startsWith('payload-'));

async function lab(t, page) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-hosted-test-')));
    t.after(async () => {
        await removeUnusedPayloads(async () => false);
        fs.rmSync(root, {recursive: true, force: true});
    });
    const site = writeArtwork(path.join(root, 'site'), 'red');
    const outputPath = path.join(root, 'job');
    fs.mkdirSync(outputPath);
    await packPayload(defineJob({outputPath, renderer: {type: 'browser', devicePixelRatio: 1, folder: site, page}}), ORIGIN.jobId);
    // The workers need only the payload.
    fs.rmSync(site, {recursive: true});
    const payloadPath = getPayloadPath(outputPath, ORIGIN.jobId);
    const render = seed =>
        new MockActivityEnvironment().run(
            snapshotCanvasArchiveDownloads,
            {
                uuid: ORIGIN.jobId,
                tag: 'general',
                seed,
                url: page,
                payloadPath,
                width: 20,
                height: 10,
                devicePixelRatio: 1,
                outputRootPath: outputPath,
                timeout: 60_000,
                frame: {fps: 30, index: 7, padding: 0, isPadded: false},
            },
            ORIGIN,
        );
    const readAsked = async seed => {
        const {files} = await JSZip.loadAsync(fs.readFileSync(path.join(outputPath, `${seed}.zip`)));
        return JSON.parse(await Object.values(files)[0].async('string'));
    };
    return {outputPath, payloadPath, render, readAsked};
}

test('frames get their own server with the engine config and URL parameters, and share one copy of the files', async t => {
    const f = await lab(t, `/?colour=blue&config=${encodeURIComponent('{"extra":1,"seed":"ignored"}')}`);
    await f.render('a');
    const copies = listCopies();
    assert.equal(copies.length, 1);
    await f.render('b');
    assert.deepEqual(listCopies(), copies);
    for (const seed of ['a', 'b']) {
        const {config, isSecureContext, search} = await f.readAsked(seed);
        assert.deepEqual([config.seed, config.extra, config.frame, config.width, config.height, config.renderMethod], [seed, 1, 7, 20, 10, 'offline']);
        assert.equal(search, 'blue');
        assert.equal(isSecureContext, true, 'WebGPU needs this');
        assert.ok(fs.statSync(path.join(f.outputPath, `${seed}.png`)).size > 0);
    }

    await removeUnusedPayloads(async () => true);
    assert.deepEqual(listCopies(), copies);
    await removeUnusedPayloads(async jobId => jobId !== ORIGIN.jobId);
    assert.deepEqual(listCopies(), []);
});

test('a frame fails when the files are gone or broken, and works once they are back', async t => {
    const f = await lab(t, '/');
    const whole = fs.readFileSync(f.payloadPath);
    fs.rmSync(f.payloadPath);
    await assert.rejects(f.render('a'), /Could not open the files of this job in .+job\.zip: it is gone/);
    fs.writeFileSync(f.payloadPath, whole.subarray(0, 100));
    await assert.rejects(f.render('a'), /Could not open the files of this job/);
    assert.deepEqual(listCopies(), []);
    fs.writeFileSync(f.payloadPath, whole);
    await f.render('a');
    assert.ok(fs.existsSync(path.join(f.outputPath, 'a.png')));
});
