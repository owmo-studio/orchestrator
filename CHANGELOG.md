# Changelog

## Unreleased

### Maintenance

- Updated `@owmo/engine` from 0.7.3 to 0.8.0 for render configuration types.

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
