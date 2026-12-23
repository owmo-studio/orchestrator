const assert = require('node:assert/strict');
const {test} = require('node:test');
const {scripts} = require('../package.json');
const {findTemporalAddress, getTemporalAddress} = require('../src/common/temporalAddress');

test('test commands use the test server, even when a production address is set', () => {
    assert.equal(getTemporalAddress({NODE_ENV: 'test', TEMPORAL_ADDRESS: 'server.test:7233'}), 'localhost:7234');
});

test('a file that is run directly never reaches production', () => {
    assert.equal(getTemporalAddress({TEMPORAL_ADDRESS: 'server.test:7233'}), 'localhost:7234');
});

test('production commands use the address from .env', () => {
    assert.equal(getTemporalAddress({NODE_ENV: 'production', TEMPORAL_ADDRESS: 'server.test:7233'}), 'server.test:7233');
});

test('production commands refuse to guess an address, and say how to test instead', () => {
    assert.equal(findTemporalAddress({NODE_ENV: 'production', TEMPORAL_ADDRESS: ''}), undefined);
    assert.throws(() => getTemporalAddress({NODE_ENV: 'production'}), /Set TEMPORAL_ADDRESS.*use the command that ends in ":test"/);
});

test('each plain command is for production, and its ":test" twin does the same for a test', () => {
    for (const name of ['worker', 'submit', 'jobs']) {
        assert.match(scripts[name], /^NODE_ENV=production /);
        assert.equal(scripts[`${name}:test`], scripts[name].replace('NODE_ENV=production', 'NODE_ENV=test'));
    }
    assert.match(scripts['server:test'], / --port 7234 /);
});
