# orchestrator

Render workflows & activities for @owmo/engine via temporal.io

## v0.x.x (Alpha)

Please **DO NOT** use this in production!

The collection of workflows in this repository are being developed in service of my art practice (OWMO Studio LTD). Please only use this as reference. I welcome you to visit my studio website to see the types of media I'm producing using these workflows.

https://www.owmo.studio/

## Workers

One command runs every kind of work. It uses the `default` profile unless you name another:

```bash
npm run worker
npm run worker -- --profile HeavyGPU
```

Profiles are in [`worker.profiles.json`](worker.profiles.json). Each one sets how many of each job type a worker runs at once. Zero, or leaving a job type out, means the worker never takes that work.

| Job type       | Work                                             |
| -------------- | ------------------------------------------------ |
| `capture`      | Ordinary frame captures, up to 8 hours each      |
| `captureHeavy` | Captures submitted as heavy, up to 24 hours each |
| `script`       | Pre/post scripts                                 |

- Every worker also moves jobs along and sets them up, whatever its profile.
- `npm run submit` asks where captures should run. Heavy captures wait until a worker that allows `captureHeavy` is running.
- Jobs with pre/post scripts need a worker that allows `script`.
- A worker runs one capture at a time, counting `capture` and `captureHeavy` together. Start another worker to run more.
- `npm run temporal` keeps jobs in memory. To keep waiting jobs after it restarts, pass a database file: `npm run temporal -- --db-filename <path>`.

## Checks

`npm run check` checks types, code style and formatting, then runs the tests. GitHub runs the same command on every push.

## License

ISC @ Owen Moore | OWMO Studio LTD
