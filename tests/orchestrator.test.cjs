const assert = require('node:assert/strict');
const {mock, test} = require('node:test');
const {ServiceError} = require('@temporalio/client');
const {Orchestrator} = require('../src/jobs/orchestrator');

test('a question that times out a moment early still says that no worker answered', async t => {
    mock.timers.enable({apis: ['Date']});
    t.after(() => mock.timers.reset());
    const orchestrator = new Orchestrator({
        workflow: {getHandle: () => ({describe: async () => ({type: 'job', status: {name: 'RUNNING'}})})},
        withDeadline: async deadline => {
            mock.timers.setTime(deadline - 1);
            throw new Error('Deadline exceeded after 9.999s');
        },
    });
    await assert.rejects(orchestrator.getJob('a'), /No worker answered/);
});

// The server drops a change that arrives just as the job ends.
function dropFirstChange({endsAfterwards}) {
    let changes = 0;
    const describe = async () => ({
        type: 'job',
        status: {name: endsAfterwards && changes > 0 ? 'COMPLETED' : 'RUNNING'},
        memo: {summary: {status: 'done', finishedAt: '2026-01-01T00:00:00.000Z'}},
    });
    const executeUpdate = async () => {
        if (++changes === 1) throw new ServiceError('Workflow Update failed', {cause: Object.assign(new Error('dropped'), {code: 9})});
        return ['s1-f2'];
    };
    const client = {workflow: {getHandle: () => ({describe, executeUpdate})}, withDeadline: (_, operation) => operation()};
    return {orchestrator: new Orchestrator(client), countChanges: () => changes};
}

test('a change that the server drops because the job ended says how it ended', async () => {
    const {orchestrator, countChanges} = dropFirstChange({endsAfterwards: true});
    await assert.rejects(orchestrator.retry('a'), /already ended \(done\)/);
    assert.equal(countChanges(), 1);
});

test('a change that the server drops is made again while the job is open', async () => {
    const {orchestrator, countChanges} = dropFirstChange({endsAfterwards: false});
    assert.deepEqual(await orchestrator.retry('a'), ['s1-f2']);
    assert.equal(countChanges(), 2);
});
