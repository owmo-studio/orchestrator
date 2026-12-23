// A stand-in for a network drive, kept in a local folder. It can go away, or hang like a share whose server
// stopped answering: a call then really holds one of Node's threads until `release`.
// Another process can use the same drive with `--require` and OWMO_FAKE_DRIVE.
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DRIVE = '/Volumes/owmo-fake-drive';
const ASYNC = ['copyFile', 'lstat', 'mkdir', 'open', 'rename', 'rm', 'stat', 'unlink', 'writeFile'];
const SYNC = ['access', 'copyFile', 'exists', 'lstat', 'mkdir', 'open', 'readdir', 'readFile', 'rename', 'rm', 'stat', 'unlink', 'writeFile'];

// The others have only their first argument as a path.
const TWO_PATHS = ['copyFile', 'rename'];
const getPaths = (name, args) => args.slice(0, TWO_PATHS.includes(name) ? 2 : 1);
const isOnDrive = target => typeof target === 'string' && (target === DRIVE || target.startsWith(`${DRIVE}/`));

function install(base) {
    const real = Object.fromEntries(ASYNC.map(name => [name, fs.promises[name]]));
    const realSync = Object.fromEntries(SYNC.map(name => [name, fs[`${name}Sync`]]));
    const getState = () => realSync.readFile(path.join(base, 'state'), 'utf8');

    async function answer() {
        while (getState() === 'hung') await (await real.open(path.join(base, 'hang'), 'r')).close();
        if (getState() === 'gone') throw Object.assign(new Error('ENOENT: the drive is gone'), {code: 'ENOENT'});
    }
    for (const name of ASYNC) {
        fs.promises[name] = async (...args) => {
            if (!getPaths(name, args).some(isOnDrive)) return real[name](...args);
            await answer();
            if (name === 'lstat' && args[0] === DRIVE) return {isSymbolicLink: () => true};
            const paths = getPaths(name, args);
            return real[name](...paths.map(arg => (isOnDrive(arg) ? path.join(base, 'files', arg.slice(DRIVE.length)) : arg)), ...args.slice(paths.length));
        };
    }
    for (const name of SYNC) {
        fs[`${name}Sync`] = (...args) => {
            if (!getPaths(name, args).some(isOnDrive)) return realSync[name](...args);
            const error = new Error(`${name}Sync on the drive would freeze the worker`);
            console.error(error);
            throw error;
        };
    }
    return () => {
        for (const name of ASYNC) fs.promises[name] = real[name];
        for (const name of SYNC) fs[`${name}Sync`] = realSync[name];
    };
}

// `state` is "on", "gone" or "hung".
function makeDrive(t, state = 'on') {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owmo-fake-drive-'));
    const set = newState => fs.writeFileSync(path.join(base, 'state'), newState);
    fs.mkdirSync(path.join(base, 'files'));
    execFileSync('mkfifo', [path.join(base, 'hang')]);
    set(state);
    // Lets every call that hangs go on with the new state.
    function release(newState) {
        set(newState);
        // Opening both ends never blocks, and wakes everyone who waits to read.
        fs.closeSync(fs.openSync(path.join(base, 'hang'), 'r+'));
    }
    t.after(() => {
        release('gone');
        fs.rmSync(base, {recursive: true, force: true});
    });
    return {
        path: DRIVE,
        files: path.join(base, 'files'),
        env: {OWMO_FAKE_DRIVE: base},
        set,
        release,
        install: () => t.after(install(base)),
    };
}

if (process.env.OWMO_FAKE_DRIVE) install(process.env.OWMO_FAKE_DRIVE);

module.exports = {makeDrive};
