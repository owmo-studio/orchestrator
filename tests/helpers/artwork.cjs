// A small artwork without WebGL, and a Git repo that holds one.
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Fills the canvas with the colour from `?colour`, reports what it was asked for, and says it's done.
const PAGE = `<!doctype html><canvas></canvas><script type="module" src="js/draw.js"></script>`;
const SCRIPT = `
const address = new URLSearchParams(location.search), config = JSON.parse(address.get('config'));
const canvas = document.querySelector('canvas');
canvas.width = config.width;
canvas.height = config.height;
const context = canvas.getContext('2d');
context.fillStyle = address.get('colour') ?? VERSION_COLOUR;
context.fillRect(0, 0, canvas.width, canvas.height);
const link = Object.assign(document.createElement('a'), {download: 'asked.json', href: URL.createObjectURL(new Blob([JSON.stringify({config, isSecureContext, search: address.get('colour')})]))});
link.click();
window.postMessage({type: 'status', data: 'done'}, window.origin);
`;

function writeArtwork(folder, colour = 'red') {
    fs.mkdirSync(path.join(folder, 'js'), {recursive: true});
    fs.writeFileSync(path.join(folder, 'index.html'), PAGE);
    fs.writeFileSync(path.join(folder, 'js/draw.js'), SCRIPT.replace('VERSION_COLOUR', JSON.stringify(colour)));
    return folder;
}

function makeRepo(folder) {
    fs.mkdirSync(folder, {recursive: true});
    const git = (...args) =>
        execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
            cwd: folder,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
    git('init', '--quiet', '--initial-branch', 'main');
    // Returns the hash.
    function commit(files) {
        for (const [name, text] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(folder, name)), {recursive: true});
            fs.writeFileSync(path.join(folder, name), text);
        }
        git('add', '--all', '--force');
        git('commit', '--quiet', '--allow-empty', '--message', 'change');
        return git('rev-parse', 'HEAD');
    }
    return {path: folder, git, commit};
}

module.exports = {makeRepo, writeArtwork};
