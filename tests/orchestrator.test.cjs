const assert = require('node:assert/strict');
const {mock, test} = require('node:test');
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
