const {condition, defineQuery, defineSignal, setHandler, sleep, upsertMemo} = require('@temporalio/workflow');

// What it does depends on which signals arrive together, as with a job and its spots.
exports.counter = async function counter() {
    let count = 0;
    let changed = false;
    let stopped = false;
    setHandler(defineSignal('add'), () => {
        count++;
        changed = true;
        void sleep('1 hour');
    });
    setHandler(defineSignal('stop'), () => {
        stopped = true;
    });
    setHandler(defineQuery('count'), () => count);
    while (!stopped) {
        await condition(() => changed || stopped);
        changed = false;
        upsertMemo({count});
    }
};
