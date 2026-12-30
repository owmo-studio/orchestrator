// The ID that a Mac program's file carries. macOS goes by it when it asks to allow the local network. Every app made with
// Electron has Electron's own, so macOS would mix this app up with others and keep it from the server.
const crypto = require('node:crypto');
const fs = require('node:fs');

const MAGIC_64_BIT = 0xfeedfacf;
const HEADER_SIZE = 32;
const LC_UUID = 0x1b;

function findUuid(program) {
    if (program.readUInt32LE(0) !== MAGIC_64_BIT) throw new Error('This is not a Mac program for one kind of processor');
    const count = program.readUInt32LE(16);
    let position = HEADER_SIZE;
    for (let i = 0; i < count; i++) {
        if (program.readUInt32LE(position) === LC_UUID) return program.subarray(position + 8, position + 24);
        position += program.readUInt32LE(position + 4);
    }
    throw new Error('This program has no ID');
}

// Always the same one for the same name, so an update keeps its permission.
function makeUuid(name) {
    const uuid = crypto.createHash('sha256').update(name).digest().subarray(0, 16);
    uuid[6] = (uuid[6] & 0x0f) | 0x50;
    uuid[8] = (uuid[8] & 0x3f) | 0x80;
    return uuid;
}

// Has to happen before the app is signed.
function setUuid(file, name) {
    const program = fs.readFileSync(file);
    findUuid(program).set(makeUuid(name));
    fs.writeFileSync(file, program);
}

const hasUuid = (file, name) => findUuid(fs.readFileSync(file)).equals(makeUuid(name));

module.exports = {hasUuid, setUuid};
