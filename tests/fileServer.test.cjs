const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {hostFolder} = require('../src/capture/fileServer');

// `fetch` would tidy up an address before it's sent.
const ask = (address, target, options) =>
    new Promise((resolve, reject) => {
        const {hostname, port} = new URL(address);
        const request = http.request({hostname, port, path: target, ...options}, async response => {
            const parts = [];
            for await (const part of response) parts.push(part);
            resolve({status: response.statusCode, headers: response.headers, text: Buffer.concat(parts).toString()});
        });
        request.on('error', reject).end();
    });

test('a folder is hosted for this machine only, until the server is closed', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-host-test-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const site = path.join(root, 'site');
    fs.mkdirSync(path.join(site, 'a folder'), {recursive: true});
    fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');
    fs.writeFileSync(path.join(site, 'index.html'), 'top');
    fs.writeFileSync(path.join(site, 'a folder/index.html'), 'inner');
    fs.writeFileSync(path.join(site, 'main.mjs'), 'module');
    fs.writeFileSync(path.join(site, 'photo.hdr'), '0123456789');
    fs.writeFileSync(path.join(site, 'empty.json'), '');
    const server = await hostFolder(site);
    const get = (target, options) => ask(server.address, target, options);

    assert.match(server.address, /^http:\/\/127\.0\.0\.1:\d+$/);
    const top = await get('/?samples=8&config=%7B%7D');
    assert.deepEqual([top.status, top.text, top.headers['content-type']], [200, 'top', 'text/html; charset=utf-8']);
    assert.equal((await get('/main.mjs')).headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal((await get('/a%20folder/')).text, 'inner');
    const folder = await get('/a%20folder?a=1?2');
    assert.deepEqual([folder.status, folder.headers.location], [301, '/a%20folder/?a=1?2']);
    assert.deepEqual([(await get('/empty.json')).status, (await get('/empty.json')).text], [200, '']);

    const part = await get('/photo.hdr', {headers: {range: 'bytes=2-4'}});
    assert.deepEqual([part.status, part.text, part.headers['content-range']], [206, '234', 'bytes 2-4/10']);
    assert.equal((await get('/photo.hdr', {headers: {range: 'bytes=7-'}})).text, '789');
    assert.equal((await get('/photo.hdr', {headers: {range: 'bytes=10-'}})).status, 416);
    const head = await get('/photo.hdr', {method: 'HEAD'});
    assert.deepEqual([head.status, head.text, head.headers['content-length']], [200, '', '10']);

    for (const target of ['/nothing.js', '/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%00', '/%zz', '//secret.txt']) {
        const {status, text} = await get(target);
        assert.deepEqual([status, text], [404, ''], target);
    }
    assert.equal((await get('/', {method: 'POST'})).status, 405);

    await server.close();
    await assert.rejects(get('/'), {code: 'ECONNREFUSED'});
});
