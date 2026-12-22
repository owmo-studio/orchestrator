const assert = require('node:assert/strict');
const {test} = require('node:test');
const {getTemporalAddress} = require('../src/common/temporalAddress');

test('test commands use the test server, even when a production address is set', () => {
    assert.equal(getTemporalAddress({TEMPORAL_ADDRESS: 'server.test:7233'}), 'localhost:7234');
});

test('production commands use the address from .env', () => {
    assert.equal(getTemporalAddress({NODE_ENV: 'production', TEMPORAL_ADDRESS: 'server.test:7233'}), 'server.test:7233');
});

test('production commands refuse to guess an address', () => {
    assert.throws(() => getTemporalAddress({NODE_ENV: 'production'}), /Set TEMPORAL_ADDRESS/);
});
