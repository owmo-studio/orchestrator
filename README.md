# orchestrator

Render workflows & activities for @owmo/engine via temporal.io

## v0.x.x (Alpha)

Please **DO NOT** use this in production!

The collection of workflows in this repository are being developed in service of my art practice (OWMO Studio LTD). Please only use this as reference. I welcome you to visit my studio website to see the types of media I'm producing using these workflows.

https://www.owmo.studio/

## Production and testing

The plain commands are for production. Add `:test` to all of them for a test:

|                  | Production                                                 | Testing                     |
| ---------------- | ---------------------------------------------------------- | --------------------------- |
| Start the server | `npm run server`, see [the server guide](server/README.md) | `npm run server:test`       |
| Start a worker   | `npm run worker`                                           | `npm run worker:test`       |
| Submit a job     | `npm run submit`                                           | `npm run submit:test`       |
| See the jobs     | `npm run jobs`                                             | `npm run jobs:test`         |
| Flush the queue  | `npm run flush`                                            | `npm run flush:test`        |
| Retry everything | `npm run retry`                                            | `npm run retry:test`        |
| Open the app     | `npm run app`, see [Render Manager](#render-manager)       | `npm run app:test`          |
| Output           | A project folder in `OUTPUT_ROOT_PATH`                     | `out/` in this repo         |
| Jobs             | Saved in a database, with daily backups                    | Gone when the server stops  |
| Port and web UI  | 7233, http://localhost:8080                                | 7234, http://localhost:8234 |

A worker shows which one it's for when it starts, and in its terminal tab. Submitting a job shows it before you confirm.

To set up a machine for production, copy [`.env.example`](.env.example) to `.env` and fill it in. Without it, the production commands stop with an error. The test commands need no settings.

| Setting            | Meaning                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| `TEMPORAL_ADDRESS` | The production server, such as `my-server.local:7233`. Required                                          |
| `OUTPUT_ROOT_PATH` | The folder that holds a folder for each project, such as `/Volumes/Renders`. `npm run submit` lists them |
| `SCRIPTS_PATH`     | The folder with your [scripts and sets](#prepost-scripts), for `npm run submit`. Workers don't need it   |
| `SCRIPT_TOOLS`     | Programs that scripts need, separated by commas. `ffmpeg` if left out. Empty means nothing extra         |

## Workers

One command runs every kind of work. It uses the `default` profile unless you name another:

```bash
npm run worker
npm run worker -- --profile Dedicated
```

Profiles are in [`worker.profiles.json`](worker.profiles.json). Each one sets which work a worker takes:

| Profile     | `execute`                  | `script` | Use it for                                        |
| ----------- | -------------------------- | -------- | ------------------------------------------------- |
| `default`   | `["general"]`              | 2        | Any machine                                       |
| `Dedicated` | `["dedicated", "general"]` | 2        | The machine that should run your `dedicated` jobs |
| `Scripts`   | `[]`                       | 4        | A machine that only runs pre/post scripts         |

- **`execute`** lists the job tags the worker takes, most important first. Execute tasks need the whole machine, such as rendering a frame, so a worker runs one at a time, however many tags it has. Start another worker to run more.
- **`script`** is how many pre/post scripts it runs at once. They are light, and run alongside the execute task.

Leaving either out means the worker never takes that work.

- Every worker also moves jobs along and sets them up, whatever its profile.
- A `dedicated` job waits until a worker that takes `dedicated` is running. Jobs with pre/post scripts need a worker with `script`.
- Each frame gets its own Chrome, which closes when the frame ends.
- A Mac stays awake while a worker is running.

### Before a worker starts

It checks that this machine can do the work. If anything is wrong, it lists every problem and doesn't start:

| Check                                                                      | Workers |
| -------------------------------------------------------------------------- | ------- |
| Chrome opens and uses the GPU, not software rendering                      | Execute |
| The tools that scripts use are installed                                   | Script  |
| No other worker, and no open job, uses a different version of Orchestrator | All     |

A production worker also warns you when its code has uncommitted changes or isn't on the `main` branch. It still starts.

### When a drive disconnects

Each task checks the drive that its own job writes to. A worker needs no drive itself, so jobs that write somewhere else, such as this Mac's own disk, carry on.

- A task whose drive is missing fails within seconds and [tries again later](#when-something-fails). Once the drive is back, `npm run retry` starts all of them at once.
- A finished frame stays on the machine's own disk until the drive is back, and is then copied over without rendering again. The wait has no limit, and doesn't count towards the frame's time limit. Cancelling the job ends it.
- That frame keeps its worker from rendering anything else. To render local jobs in the meantime, start a second `npm run worker` in another terminal.
- A drive that's connected but doesn't answer counts as missing too.

`npm run jobs -- workers` lists every worker with its state, what it's running and when it was last seen. One that crashed is shown as lost contact for about an hour, or until a worker starts on that machine again.

### What a worker shows

One line for each thing that happens to a job, such as:

```
10:52:01  blue study: capture 0a1b frame 57 started
10:53:01  blue study: capture 0a1b frame 57 after 1m 0s: Sample 500/2000 (25%)
10:53:33  blue study: capture 0a1b frame 57 done in 1m 32s
10:53:40   FAILED  blue study: script encode.sh for 0a1b, after 2s
          Script exited with code 1
          Tries again in 1m 0s, or at once with "npm run retry".
```

Trouble is in red and starts with a word in capitals:

| Word            | Meaning                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `FAILED`        | A task failed. The lines below it say why, and when it tries again                                                          |
| `DRIVE MISSING` | A task failed because this machine can't see the drive that its job writes to                                               |
| `CAN'T SAVE`    | A finished frame waits for its drive and holds up this worker. It repeats every 5 minutes and shows in the terminal's title |
| `NO SERVER`     | A finished task waits for the Temporal server to answer                                                                     |

- What artwork and scripts print shows once a minute, and only the latest line.
- An error that artwork reports without failing the frame, such as a missing image, shows straight away. Each one shows once, up to three per frame.
- None of this is sent to Temporal. It only keeps the error of a failed task, cut to 2,000 characters, which `npm run jobs` shows too.

### Stopping a worker

| Action                        | Result                                                      |
| ----------------------------- | ----------------------------------------------------------- |
| Ctrl+C once                   | Finishes the current work, takes nothing new, then stops    |
| Ctrl+C twice                  | Stops now and hands the work back for another worker        |
| Closing the terminal, or kill | Same as Ctrl+C twice                                        |
| A crash, or `kill -9`         | The next worker to start on that machine clears up after it |

After a crash, or after losing contact with the server, a task waits up to 5 minutes before another worker takes it.

## Jobs

`npm run submit` asks for everything a job needs. It then shows the whole job before you confirm. It needs only a running server, and the job waits there until a worker takes it. `npm run jobs` shows and changes jobs. The start of a job's ID is enough.

| Command                                | What it does                                                       |
| -------------------------------------- | ------------------------------------------------------------------ |
| `npm run jobs`                         | Lists open jobs in the order they run. Add `-- list --all` for all |
| `npm run jobs -- view <job>`           | Shows one job, what is failing and what is running                 |
| `npm run jobs -- tasks <job>`          | Lists its frames and scripts. Narrow it with `--state failing`     |
| `npm run jobs -- retry <job> [task …]` | Runs failing tasks again now. Every one, unless you name some      |
| `npm run jobs -- skip <job> [task …]`  | Carries on without them and what needs them. This is final         |
| `npm run jobs -- cancel <job>`         | Stops the job for good, and keeps the files it finished            |
| `npm run jobs -- pause <job>`          | Finishes what has started and starts nothing more, until `resume`  |
| `npm run jobs -- priority <job> high`  | Changes the priority: `urgent`, `high`, `normal` or `low`          |
| `npm run jobs -- workers`              | Lists every worker, what it's doing and what it's waiting for      |

For plain data in scripts, use `npm run -s jobs -- list --json`.

### Render Manager

A Mac app that shows the same jobs in a window. "Active" lists the jobs that are open, "Closed" the ones that are done, cancelled or failed, and "Workers" the workers. Open a job to see its sequences and frames, with 100 frames to a group in longer sequences, and click a row for its errors, its latest image and its settings.

```bash
npm run app:install
npm run app
```

The first command is only needed once, and after an update. Machines that only render don't need the app.

Right-click a row to change it. Select several with Shift or Command to change them together:

| On a job                                                             | On a sequence, frame or script |
| -------------------------------------------------------------------- | ------------------------------ |
| Retry or skip what is failing, pause, resume, set priority or cancel | Retry or skip what is failing  |
| Show its folder in Finder, or copy its path                          | The same, once it has a file   |

- Skipping and cancelling ask first, because both are final.
- Pausing a job and changing its priority also [flush the queue](#what-runs-next), so the change counts from the next task.
- Changes and details need a running worker, like `npm run jobs`. The list of jobs doesn't.
- Project, Status, Tag and Priority at the top choose which jobs show. A line above the list says when some are hidden. Changes never reach those.
- A `>_` marks a script, and a picture marks a render. Workers shows where each one belongs, such as "entropy › Study › Frame 12 › encode.sh".
- "Issue" is for something in the setup that holds work up without a failure. "No worker" means that no running worker executes the job's tag or runs its scripts. "No drive" means that a finished frame can't be saved. The rows above show it too.
- Work that is lined up for a worker but hasn't started is "Queued". The rest is "Pending", which is `waiting` in `npm run jobs`.
- "Elapsed" under Closed runs from the start of a job's first script or frame until the job ended, with any waiting in between.
- Click a column heading to sort by it, again to turn it around, and once more for the order the jobs run in.

To keep it in your Applications folder, run `npm run app:package`, open the `.dmg` in `app/release` and drag the app to Applications. It opens from there like any other app, and closing its window quits it. It asks for the production server's address the first time, such as `localhost:7233`. If macOS asks to let it find devices on your local network, allow it, or it can't reach a server on another machine. You can change that under System Settings > Privacy & Security > Local Network. To update it, do the same again. Apple hasn't signed it, so build it on the Mac that uses it.

### Where files go

`npm run submit` asks for a project and a label. The job then makes its own folder, `<project>/<date>_<label>`, such as `entropy/2026-12-31_first-study`. The label becomes lowercase, with dashes for spaces and underscores. If the folder exists, or an open job will make it, the name gets a version: `2026-12-31_first-study_v2`.

The projects are the folders in `OUTPUT_ROOT_PATH`. To add one, make its folder first. You can also choose another folder by its path.

### Job files

Each job saves its settings as `job.json` in its output folder. Submit that file, or one you wrote yourself, to run it again. The only question is a final yes:

```bash
npm run submit -- --file job.json
```

It writes to the same folder again. `job.json` also has the `id` and `submittedAt` of the job that wrote it. They're ignored when you submit it, and the new job gets its own.

Everything that is wrong with a file is listed at once, and nothing is submitted until all of it is fixed. A short file looks like this:

```json
{
    "format": 2,
    "name": "blue study",
    "outputPath": "/Volumes/Renders/blue-study",
    "seeds": ["0a1b", "2c3d"],
    "sequence": {"frames": "0-99", "fps": 30},
    "width": 1920,
    "height": 1080,
    "renderer": {"type": "browser", "url": "https://example.com/artwork"}
}
```

Leave out `sequence` for one still frame per seed. These settings are optional:

| Setting                     | Meaning                                                                        | Otherwise                      |
| --------------------------- | ------------------------------------------------------------------------------ | ------------------------------ |
| `priority`                  | `urgent`, `high`, `normal` or `low`                                            | `normal`                       |
| `tag`                       | `general` or `dedicated`: which workers can run its frames                     | `general`                      |
| `randomSeeds`               | How many random seeds to make, instead of `seeds`                              |                                |
| `frameTimeLimitMinutes`     | Stops a frame that takes longer, and counts it as failed. 1,439 at most        | 8 hours, or 24 for `dedicated` |
| `scripts`                   | [Scripts](#prepost-scripts) to run before and after, in the same form as a set | None                           |
| `sequence.padding`          | Digits in the frame numbers                                                    | Fits the highest frame         |
| `sequence.perSeedDirectory` | Gives each seed its own folder                                                 | `true`                         |
| `renderer.devicePixelRatio` | Pixels rendered for each pixel of the page                                     | 1                              |

The last part of `outputPath` is created if needed. If it exists, files with the same name are replaced.

### Artwork from a commit or a folder

A job with a `url` needs that server to keep running, unchanged, until the last frame is done. A job can bring its own files instead. Then nothing else has to run, and the machine that submitted it can be turned off.

Give a Git commit, with a command that builds it if it needs one:

```json
"renderer": {
    "type": "browser",
    "commit": {
        "repo": "https://github.com/owner/artwork",
        "ref": "v1.2.0",
        "build": "npm ci && npm run build",
        "folder": "dist"
    },
    "page": "/?samples=8&padding=0.06"
}
```

Or a folder that's ready to host, such as work that isn't committed:

```json
"renderer": {
    "type": "browser",
    "folder": "/path/to/files",
    "page": "/index.html?samples=8"
}
```

| Setting         | Meaning                                                                             | Otherwise      |
| --------------- | ----------------------------------------------------------------------------------- | -------------- |
| `commit.repo`   | The address of a Git repository, or its path on this machine                        |                |
| `commit.ref`    | A tag, a branch or a full commit hash. `job.json` gets the full hash                |                |
| `commit.build`  | A bash command to run in the repo first                                             | None           |
| `commit.folder` | The folder of the repo to host                                                      | The whole repo |
| `folder`        | The folder to host. In a job file, its path can start from the job file's folder    |                |
| `page`          | What comes after the host in a URL, with its parameters. They work as they do there | `/`            |

- **Submitting packs the files on your machine,** into `.payloads/<job ID>.zip` next to the job's output folder. Workers need no access to the repo, and never build anything. If the build or the copy fails, nothing is submitted.
- **The worker that renders a frame hosts the files,** on its own machine and only while that frame renders. WebGPU works without https there.
- **The payload is deleted when the job is done or cancelled.** It stays while a job is paused or failing. If the drive is away, deleting it is tried again for 30 days.
- **Hidden files stay out,** such as `.git` and `.env`. The rest can be up to 1 GB. If only part of a repo is needed, host a folder that `build` makes.
- **Only plain files are hosted.** A page that needs a server of its own needs a `url`. A site that is built for a subfolder, such as `/artwork/`, needs a build for `/`.

### Pre/post scripts

A job can run bash scripts before (`pre`) and after (`post`) each frame, each sequence and the whole job (`work`). A set is a JSON file that names them:

```json
{
    "name": "MP4",
    "description": "Encodes each sequence",
    "sequence": {
        "post": [{"path": "../scripts/encode.sh", "args": ["mp4", "20"]}]
    }
}
```

`npm run submit` lists the sets in the `configurations` folder of `SCRIPTS_PATH`. Paths start from the set's own folder. Scripts in a list run one after another.

**A job takes a copy of its scripts when you submit it.** Every worker runs that copy, and `job.json` has it under `files`, so running the job again uses the same scripts. To use a newer script instead, change its `path` in `job.json` to the file.

A script's options from `args` are `$1`, `$2` and so on. It can read these by name, and one that doesn't apply is empty:

| Variable                                 | Meaning                                                                     |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| `EXEC_DIR`                               | The folder with the files                                                   |
| `TEMP_DIR`                               | An empty folder for temporary files, on the worker's own disk. It's removed |
| `EVENT`, `WHEN`                          | `frame`, `sequence` or `work`, and `pre` or `post`                          |
| `SEED`, `WIDTH`, `HEIGHT`                | For frames and sequences                                                    |
| `PADDING`, `FRAMERATE`, `COUNT`, `FRAME` | For sequences and their frames. `COUNT` is for the whole sequence only      |

- It stops at the first command that fails, and the task then counts as failed.
- It can't load files from its own folder, because only the script itself goes with the job. A job's scripts can be up to 100 KB together.
- The programs it uses have to be on every machine that runs scripts. List them in `SCRIPT_TOOLS`.

[`templates/script-bash.sh`](templates/script-bash.sh) is a start for a new one.

### When something fails

A frame or script that fails gives up its spot and tries again after a minute. The wait doubles each time it fails: 2 minutes, 4, 8 and so on, up to a day. It keeps trying until it works, you skip it, or you cancel the job. Everything that doesn't depend on it carries on.

The job needs attention until then. `npm run jobs -- view <job>` shows each failing task with its last error, how often it failed and when it tries next.

- **Fixed the cause?** Run `npm run retry`. It ends every wait in every job at once, and the next wait is a minute again. `npm run jobs -- retry <job>` does it for one job.
- **Can't be fixed?** Run `npm run jobs -- skip <job> <task>`. It also skips everything that needs the task: the scripts after it, then the `post` scripts of its sequence, then those of the job. Skipping a script that runs before frames skips those frames too. Other frames and sequences carry on. The command lists it all before it asks, and there is no way back.

A job with nothing left to do is done, even if some of it was skipped. Once 100 of a job's tasks are failing, the job itself is probably at fault, so it starts nothing new until some of them work or are skipped.

A page that answers with an error, such as 404 or 503, fails its frame straight away. One that hasn't started to answer after 2 minutes fails it too. A machine that crashes or loses contact counts as a failure. Stopping a worker doesn't.

### What runs next

| Priority | Use it for                      | When it runs                         |
| -------- | ------------------------------- | ------------------------------------ |
| `urgent` | Work you need as soon as it can | Before every other job               |
| `high`   | Work you need before the rest   | Before every `normal` and `low` job  |
| `normal` | Everyday work                   | In the order submitted               |
| `low`    | Work you'll look at later       | Only while no other job has work due |

Priority applies within each tag. A worker that takes both always runs waiting `dedicated` tasks before `general` ones, even urgent ones. To run general work there first, stop the worker and start it with the `default` profile.

Up to 10 `general`, 10 `dedicated` and 10 script tasks are handed to workers at a time, across all jobs. Each free spot goes to the job with the highest priority, then the one submitted first. A job hands out all of one sequence's frames before the next sequence starts. The limit is `POOL_SIZE` in [`constants.ts`](src/constants.ts).

A new job waits for a spot if all 10 are taken, even if it's urgent. To let it in sooner, flush the queue after you submit it:

```bash
npm run flush
```

This takes back the spot of every task that no worker has started, and gives the spots out again by priority. Running work carries on, and the next free worker takes the most important task. Flush after raising a job's priority too. If a job has scripts that run before its frames, flush once they're done, because only tasks that can start now get a spot.

If you can't wait for a worker to finish, flush first, then press Ctrl+C twice on a worker and start it again. The work it dropped keeps its spot and starts over later.

#### One execute task at a time

Temporal gives each task queue its own slots, so a worker with two tags would normally run a task from both. Here the two share one slot ([`sharedSlot.ts`](src/workers/sharedSlot.ts)). When a task ends, the worker asks the server whether more important work is waiting, and then takes its next task from only that queue.

A `dedicated` task can still arrive just after a `general` one started. The worker hands it back, which doesn't count as a failure, and takes it next. So a dedicated job waits for the frame that is running, and sometimes for one more.

### In code

[`Orchestrator`](src/jobs/orchestrator.ts) does everything these commands do, and is all they use. Its answers are plain data, described in [`types.ts`](src/jobs/types.ts).

### Upgrading

Finish or cancel every job, including those that need attention, then stop every worker and update every machine. A worker refuses to start while a job or another worker uses a different version, and names it.

## Checks

`npm run check` checks types, code style and formatting, then runs the tests. GitHub runs the same command on every push.

`npm --prefix app run check` does the same for the [Render Manager](#render-manager), once both are installed. GitHub runs it on Linux on every push. To check it on a Mac too, start "Checks" by hand on the Actions page. Its tests open the real app against a temporary Temporal server, never one that is already running. The app is in [`app/`](app), with its own `package.json`. It uses Orchestrator only through [`src/client.ts`](src/client.ts).

## License

ISC @ Owen Moore | OWMO Studio LTD
