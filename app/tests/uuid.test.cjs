const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {hasUuid, setUuid} = require('../scripts/uuid.cjs');

// The start of a Mac program: its header, another command, and the one with the ID.
function makeProgram() {
    const program = Buffer.alloc(32 + 16 + 24 + 8, 0xaa);
    program.writeUInt32LE(0xfeedfacf, 0);
    program.writeUInt32LE(2, 16);
    program.writeUInt32LE(0x19, 32);
    program.writeUInt32LE(16, 36);
    program.writeUInt32LE(0x1b, 48);
    program.writeUInt32LE(24, 52);
    return program;
}

test('gives a Mac program its own ID, and changes nothing else', t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'uuid-'));
    t.after(() => fs.rmSync(folder, {recursive: true}));
    const file = path.join(folder, 'program');
    fs.writeFileSync(file, makeProgram());
    assert.equal(hasUuid(file, 'one'), false);
    setUuid(file, 'one');
    assert.equal(hasUuid(file, 'one'), true);
    assert.equal(hasUuid(file, 'another'), false);
    const changed = fs.readFileSync(file);
    changed.fill(0xaa, 56, 72);
    assert.deepEqual(changed, makeProgram());
});

test('refuses a file that is not a Mac program', t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'uuid-'));
    t.after(() => fs.rmSync(folder, {recursive: true}));
    const file = path.join(folder, 'text');
    fs.writeFileSync(file, 'Only some text, and nothing else');
    assert.throws(() => setUuid(file, 'one'), /not a Mac program/);
});
