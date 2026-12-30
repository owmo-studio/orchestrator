# Changelog

## 0.19.0 — 2026-12-30

Finish or cancel every job before you update, because workers can't continue one that uses the old name.

- The task that renders a frame is now called `renderCanvas` instead of `snapshotCanvasArchiveDownloads`. A worker shows it as `render` instead of `capture`. Job files and settings stay the same.
- A Mac app, the [Render Manager](README.md#render-manager), shows the queue, finished jobs and workers. Right-click a job, sequence or frame to retry, skip, pause, resume, cancel or change its priority. It's optional, and has its own install: `npm run app:install`, then `npm run app`.

## 0.18.0 — 2026-12-28

Update every machine together, because older workers can't render a job that brings its own files.

- A job can bring its own files, from a Git commit or a folder, instead of using a URL. Nothing has to keep a server running until it's done. Submitting builds and packs the files, and each worker hosts them for its own frames. `npm run submit` asks which of the three to use. See [Artwork from a commit or a folder](README.md#artwork-from-a-commit-or-a-folder).
- Commands close at once when `TEMPORAL_ADDRESS` is a name, such as `my-server.local:7233`. Before, they could stay open for more than a minute after they were done.
- A page that hasn't started to answer after 2 minutes fails its frame, which tries again later. Before, it could hold a worker until the frame's time limit. Time spent rendering doesn't count.
- The tests no longer leave scripts running.

## 0.17.0 — 2026-12-23

Update every machine together, because workers write `job.json`.

- `npm run submit` asks for a project and a label instead of suggesting a folder. The projects are the folders in `OUTPUT_ROOT_PATH`. To write to an exact folder, use a job file.
- The job's folder is `<date>_<label>`, such as `2026-12-31_first-study`, without the job ID. The label becomes lowercase, with dashes for spaces and underscores. If the name is taken, it gets a version, such as `_v2`. Older jobs keep the folders they have.
- `job.json` has the job's `id` and `submittedAt`, so a folder can be matched to its job.

## 0.16.0 — 2026-12-23

### Breaking changes

- A script gets what it runs for as variables, such as `$SEED`, `$FRAME` and `$EXEC_DIR`. Its own options are now `$1`, `$2` and so on. Before, both were in one list of arguments. Update your scripts together with this version.
- A script has to be a single file. `npm run submit` refuses one that loads others from its own folder.

### Features

- A job takes a copy of its scripts when you submit it, and keeps it in `job.json` too. Only the machine you submit from needs the script files, and changing them doesn't change jobs that are already submitted.
- `npm run submit` lists your sets of scripts by name. Set `SCRIPTS_PATH` in `.env` to the folder they are in.
- Paths of scripts can start from the folder of the file that names them.
- Every script gets an empty folder for temporary files, which is removed when it ends.

## 0.15.0 — 2026-12-23

### Breaking changes

- A failed task is no longer suspended after three runs. It gives up its place, waits a minute and tries again. The wait doubles each time, up to a day, until the task works or you skip it. `npm run jobs -- tasks <job> --state suspended` is now `--state failing`.
- Skipping a task also skips everything that needs it: the scripts after it, then the `post` scripts of its sequence and of the job. Before, skipping an encode still ran the script that deletes its frames. The command lists everything it will skip before it asks.
- Workers no longer check, need or show `OUTPUT_ROOT_PATH`. Each task checks the drive that its own job writes to, so jobs on this machine's own disk run while another drive is missing. `npm run submit` still suggests the folder.

### Features

- `npm run retry` ends every wait in every job at once, such as after fixing a drive or a website. `npm run jobs -- retry <job>` does it for one job.
- `npm run jobs -- view` shows how often each failing task failed and when it tries next.
- Failures stand out in a worker's terminal, in red and with a word in capitals. A finished frame that can't be saved repeats every 5 minutes, and shows in the terminal's title until its drive is back.

### Fixes

- A frame that is handed out a second time, after `npm run flush` or a retry, is saved. Before, it was rendered and then thrown away with "The job ended before this was finished".
- A page that answers with an error, such as 404 or 503, fails its frame straight away instead of at the time limit.

## 0.14.0 — 2026-12-23

### Breaking changes

- Frames are now `execute` tasks, and a job has a `tag` that says which workers can run them: `general` instead of `capture`, and `dedicated` instead of `captureHeavy`. Job files use format 2, with `tag` instead of `captureType`. Files in format 1 still work.
- Worker profiles list the tags they take, such as `{"execute": ["dedicated", "general"], "script": 2}`. The `HeavyGPU` profile is now `Dedicated`.

### Features

- A worker can take both `dedicated` and `general` jobs, and still runs one frame at a time. Dedicated work goes first, and general work fills the time when there is none.
- Any job can allow up to 24 hours for each frame. Before, only heavy ones could.

### Fixes

- `npm run jobs -- view` no longer fails with "Unexpected end of JSON input" once one of the job's scripts has been running for a few seconds.

## 0.13.0 — 2026-12-23

### Features

- Jobs can be `urgent`, which runs before `high`. The others are unchanged, so existing job files still work.
- `npm run flush` hands out the places in line again by priority, so an urgent job doesn't wait behind the 10 tasks of each type that were already lined up. Running work carries on.

## 0.12.0 — 2026-12-23

### Breaking changes

- The plain commands are now for production, and adding `:test` makes them for testing. **`npm run worker`, `npm run submit` and `npm run jobs` used to mean a test**, so use `worker:test`, `submit:test` and `jobs:test` for that now.
- `npm run temporal` is now `npm run server:test`. The `.prod` commands are gone.

### Features

- A worker shows whether it's for production or a test when it starts, with its server, output folder and what it runs. The terminal's tab shows which one it is too.
- A production worker warns you when its code has uncommitted changes or isn't on the `main` branch.
- `npm run submit` shows every setting of the job, and where it's going, before you confirm.
- `.env.example` lists the settings that production needs.
- A worker's screen shows only what happens to its jobs, one line at a time: what started, how long it took, and why it failed. What artwork and scripts print shows once a minute at most. Temporal's own messages are gone, except its warnings and errors.
- A worker no longer clears its screen every 15 minutes, so you can scroll back to anything it did.

### Fixes

- Errors are cut to 2,000 characters before they're sent to Temporal, which limits how much a job can hold. One from artwork could be any length, such as a whole shader.
- `npm run jobs` shows errors with ffmpeg's progress output on one line, instead of breaking up the table.

## 0.11.1 — 2026-12-22

### Fixes

- Every file that artwork downloads is now collected, however many it starts at once. Chrome silently dropped all but 10 a second, so a fast Looking Glass image could lose most of its views.
- A frame fails with a clear error when Chrome starts fewer downloads than the artwork asked for, instead of publishing an incomplete zip.
- Changing a job at the moment it ends says how it ended, instead of `Workflow Update failed`.

## 0.11.0 — 2026-12-22

### Breaking changes

- Jobs submitted to earlier versions can't be carried over. Finish or cancel every job before you upgrade, including any that are stuck. A worker now refuses to start while a job from another version is open, and names it.
- `npm run worker.prod` needs `OUTPUT_ROOT_PATH` in `.env`. A worker that runs scripts also needs `ffmpeg`, unless `SCRIPT_TOOLS` says otherwise.
- A job whose pre/post scripts don't exist on the machine that submits it is refused.
- Removed the worker's `--relaunch` option. Each capture now has its own Chrome, so there is nothing to relaunch.
- The test server from `npm run temporal` moved to port 7234, with its web UI on 8234. `npm run worker` and `npm run submit` use it, so they can't reach a production server by accident.
- `npm run worker.prod` and `npm run submit.prod` stop with an error when `TEMPORAL_ADDRESS` isn't set.

### Features

- A frame or script that fails three times is suspended with its error, instead of trying forever. The rest of the job carries on, and `npm run jobs` can retry or skip it, or cancel the job.
- `npm run jobs` lists jobs in the order they run, shows one in detail, and pauses, resumes or reprioritises it. Add `--json` for plain data.
- Jobs have a name and a high, normal or low priority.
- All jobs share pools of 10 tasks for each type, so an urgent job starts soon and one stuck frame no longer leaves machines idle.
- One JSON file can hold a whole job. Each job saves its own as `job.json` in its output folder, and `npm run submit -- --file job.json` runs it again.
- A job file can set a time limit for each frame. A frame that passes it counts as a failed run.
- Jobs are checked before they start, including the web address, output folder, scripts, seeds and frame ranges. Every problem is listed at once.
- A worker checks its machine before it takes work: the output drive, Chrome and the GPU, the tools that scripts need, and the versions of other workers. It lists every problem at once.
- A machine whose output drive disconnects takes no new work, and carries on when the drive is back. No runs are used up.
- Captures are kept on the machine's own disk until they are complete, then copied to the output folder. If the drive is missing by then, the finished frame waits for it instead of rendering again.
- `npm run jobs -- workers` lists every worker, what it's doing and what it's waiting for.
- The `Orchestrator` class does everything the commands do, ready for a UI.
- `npm run server` runs a production Temporal server in Docker, from a setup kept in this repo. It saves jobs in a database with daily backups, keeps finished jobs for 30 days and restarts by itself.
- Test and production queues use one partition, which reliable priorities depend on.
- Each capture starts its own Chrome and closes it afterwards. This replaces the shared Chrome with its memory limits and restarts, and adds about half a second per frame.
- Ctrl+C once lets a worker finish its current work before it stops. Twice stops it now and hands the work straight back.
- A worker clears up Chrome processes, scripts and capture folders left by a worker that crashed on the same machine.
- Captures and scripts can lose contact with the server for 5 minutes before they start again, instead of 30 or 60 seconds.
- A Mac no longer goes to sleep by itself while a worker is running.

### Fixes

- Trouble closing Chrome no longer discards a finished frame.
- Work that finishes while the server can't be reached keeps its result until the server answers, instead of running again.
- A capture checks that its PNG is complete and matches the canvas before publishing. A canvas too large for Chrome used to publish an empty PNG as a success.
- `npm run submit` prints every error and exits as failed, including when it can't reach the server.
- Reversed frame ranges are rejected at the prompt, and the suggested padding fits the highest frame number.
- Cancelling a script stops everything it started, and force-stops whatever is left after 5 seconds. A script's error output is logged while it runs.

### Maintenance

- Types, code style, formatting and tests now run on every push. `npm run check` runs the same checks locally.

## 0.10.0 — 2026-12-21

### Breaking changes

- One `worker` command replaces `worker.render` and `worker.script`. Let running jobs finish, stop every old worker, and update every machine before starting new workers or submitting jobs. Jobs submitted to earlier versions won't resume.
- Removed the `QUEUE` environment variable. Worker profiles now control which work a machine takes.

### Features

- Worker profiles in `worker.profiles.json` set how many captures, heavy captures and scripts a worker runs at once. Choose one with `--profile`.
- Captures can be submitted as heavy. They wait for a worker that allows them and can render for up to 24 hours.

### Fixes

- New jobs no longer wait for the current capture to finish before their setup can run.

## 0.9.0 — 2026-12-04

### Features

- New exploration batches and the CLI's suggested seed use Engine 1.0.0's format of 64 lowercase hexadecimal digits. Supplied seeds keep their exact value, including any `0x` prefix. Existing exploration batches keep their seed format when they resume.

### Fixes

- Render URLs now accept literal percent signs in Engine configuration values such as CSS widths. Job settings override URL configuration values, and application query parameters stay in the URL.

### Maintenance

- Updated `@owmo/engine` from 0.7.3 to 1.0.0.

## 0.8.6 — 2026-11-29

### Fixes

- Large explorations now advance past the first 500 seeds when Temporal continues the job.
- The worker publishes PNG and ZIP outputs only after the artwork reports `done` and its downloads finish. A timeout or cancellation skips publication.
- If Chrome hangs during shutdown, the worker sends `SIGTERM` after five seconds and escalates to `SIGKILL` if needed.
- An unwritable output directory now fails the capture before rendering begins, including when a NAS mount is unavailable.

### Features

- Workers record browser restarts and shutdowns in `logs/process-events.jsonl` for diagnosing stalled renders.

### Maintenance

- Updated the Temporal TypeScript SDK to 1.27.0 and Puppeteer to 25.19.0.
