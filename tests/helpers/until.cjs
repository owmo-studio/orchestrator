const assert = require('node:assert/strict');
const {setTimeout: delay} = require('node:timers/promises');

async function until(condition, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await condition();
        if (value) return value;
        assert.ok(Date.now() < deadline, `timed out waiting for ${condition}`);
        await delay(20);
    }
}

function isRunning(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

module.exports = {isRunning, until};
