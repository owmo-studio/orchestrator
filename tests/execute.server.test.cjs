// One worker that takes dedicated and general work, with the real slot it shares between them and fake frames.
const assert = require('node:assert/strict');
const net = require('node:net');
const {setTimeout: pause} = require('node:timers/promises');
const {after, before, describe, test} = require('node:test');
const {Client} = require('@temporalio/client');
const {NativeConnection, Worker} = require('@temporalio/worker');
const {DriveWatch} = require('../src/workers/driveWatch');
const {hasWaitingTasks} = require('../src/workers/server');
const {SharedSlot, TURN_MS} = require('../src/workers/sharedSlot');
const {createTuner} = require('../src/workers/slots');
const {defineJob, frames} = require('./helpers/jobs.cjs');
const {gate, openLab, startLabServer} = require('./helpers/server.cjs');
const {until} = require('./helpers/until.cjs');

const QUEUES = ['execute-dedicated', 'execute-general'];
const NAMESPACES = ['near', 'far'];

let server;
before(async () => {
    server = await startLabServer(NAMESPACES);
});
after(() => server?.stop());

// Passes everything on late, in both directions.
async function openSlowRoute(delayMs) {
    const sockets = new Set();
    const relay = net.createServer(incoming => {
        const outgoing = net.connect(Number(server.address.split(':')[1]), '127.0.0.1');
        for (const [from, to] of [
            [incoming, outgoing],
            [outgoing, incoming],
        ]) {
            sockets.add(from);
            from.on('data', data => setTimeout(() => to.writable && to.write(data), delayMs));
            from.on('close', () => setTimeout(() => to.destroy(), delayMs));
            from.on('error', () => {});
        }
    });
    await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
    const close = () => {
        for (const socket of sockets) socket.destroy();
        relay.close();
    };
    return {address: `127.0.0.1:${relay.address().port}`, close};
}

async function openSharedWorker(t, namespace, delayMs) {
    const {address, close} = await openSlowRoute(delayMs);
    const lab = await openLab(server, namespace, {workers: {}});
    const connection = await NativeConnection.connect({address});
    const client = new Client({connection, namespace});
    const slot = new SharedSlot(QUEUES, queue => hasWaitingTasks(client, connection, queue));
    const f = {started: [], handedBack: [], running: 0, mostRunning: 0, hold: gate()};
    async function render({seed, frame}) {
        f.started.push(`${seed}/${frame.index}`);
        f.mostRunning = Math.max(f.mostRunning, ++f.running);
        const startedAt = Date.now();
        await f.hold.opened;
        f.running--;
        return {machine: 'strong', startedAt, finishedAt: Date.now()};
    }
    const workers = [];
    for (const taskQueue of QUEUES) {
        const snapshotCanvasArchiveDownloads = params =>
            slot
                .run(taskQueue, () => render(params))
                .catch(err => {
                    f.handedBack.push(params.seed);
                    throw err;
                });
        const tuner = createTuner(1, new DriveWatch(), slot.getGate(taskQueue));
        workers.push(await Worker.create({connection, namespace, taskQueue, activities: {snapshotCanvasArchiveDownloads}, tuner}));
    }
    const done = Promise.all(workers.map(worker => worker.run()));
    slot.start();
    t.after(async () => {
        f.hold.open();
        for (const worker of workers) worker.shutdown();
        await done;
        await connection.close();
        close();
        await lab.close();
    });
    const submit = (seed, count, tag) => lab.orchestrator.submit(defineJob({seeds: [seed], tag, outputPath: `/tmp/${seed}`, sequence: frames(count)}));
    return {f, lab, submit};
}

describe('one slot for two queues', {concurrency: true}, () => {
    for (const [namespace, delayMs] of [
        ['near', 0],
        ['far', 200],
    ]) {
        test(`a dedicated frame that arrives while a general one runs goes next, ${delayMs * 2} ms from the server`, async t => {
            const {f, lab, submit} = await openSharedWorker(t, namespace, delayMs);
            // With nothing to do, the worker asks both queues for work.
            await pause(TURN_MS + 500);
            const general = await submit('g', 6, 'general');
            await until(() => f.started.length === 1, 20_000);
            const dedicated = await submit('d', 2, 'dedicated');
            await until(() => f.handedBack.length === 1, 20_000);
            assert.deepEqual([f.started.length, f.handedBack], [1, ['d']]);
            f.hold.open();

            for (const id of [general, dedicated]) await lab.waitFor(id, job => job.status === 'done');
            assert.deepEqual(f.started.slice(1, 3).sort(), ['d/1', 'd/2'], `ran ${f.started}`);
            assert.equal(f.mostRunning, 1);
            assert.equal(new Set(f.started).size, 8);
            assert.equal(f.started.length, 8);
            for (const id of [general, dedicated]) {
                const {tasks} = await lab.orchestrator.listTasks(id);
                assert.ok(tasks.filter(task => task.kind === 'execute').every(task => task.runs === 1));
            }
        });
    }
});
