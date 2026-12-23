// Runs as a separate process: registers as a worker, starts some work, then waits to be killed.
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {Chrome} = require('../../src/capture/chrome');
const {WorkerRun} = require('../../src/workers/workerRun');

const [runsPath, outputPath, withChrome] = process.argv.slice(2);
(async () => {
    const run = await WorkerRun.start(runsPath);
    const capturePath = run.makeCaptureDirectory();
    const partialPath = run.trackPartialFile(outputPath);
    await fs.promises.writeFile(partialPath, 'half a frame');
    fs.writeFileSync(path.join(capturePath, 'capture.png'), 'a finished frame');
    const script = spawn('bash', ['-c', 'sleep 300 & echo $!; exec 1>&-; wait'], {detached: true, stdio: ['ignore', 'pipe', 'ignore']});
    run.trackScript(script.pid);
    const scriptChild = Number(await new Promise(resolve => script.stdout.once('data', resolve)));
    // This script ends by itself, and leaves a program running in its group.
    const endedScript = spawn('bash', ['-c', `"${process.execPath}" -e 'setTimeout(() => {}, 300000)' > /dev/null & echo $!`], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {...process.env, ...run.scriptEnvironment},
    });
    run.trackScript(endedScript.pid);
    const leftoverPid = Number(await new Promise(resolve => endedScript.stdout.once('data', resolve)));
    const chromePid = withChrome ? (await new Chrome().launch()).process().pid : undefined;
    console.log(JSON.stringify({runPath: run.path, capturePath, partialPath, scriptPid: script.pid, scriptChild, leftoverPid, chromePid}));
    setInterval(() => {}, 1000);
})();
