const assert = require('node:assert/strict');
const {test} = require('node:test');
const {composeEngineConfigURL} = require('../src/common/helpers');

test('URL config keeps literal CSS and job seed types, with application parameters outside config', () => {
    const css = 'canvas{width:100%} /* %2F */';
    const url = new URL('https://art.test/render?variant=print&variant=proof');
    url.searchParams.set('config', JSON.stringify({css, seed: 'artwork-default', width: 128}));

    for (const seed of ['0x001', 0]) {
        const merged = new URL(composeEngineConfigURL(url.href, {seed, width: 256}));
        assert.deepEqual(JSON.parse(merged.searchParams.get('config')), {css, seed, width: 256});
        assert.deepEqual(merged.searchParams.getAll('variant'), ['print', 'proof']);
    }
});
