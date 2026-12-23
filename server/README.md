# Production Temporal server

Temporal, its web UI and one Postgres database, in Docker. The images are Temporal's and Postgres's own, at fixed versions.

| Command                            | What it does                                                   |
| ---------------------------------- | -------------------------------------------------------------- |
| `npm run server`                   | Installs the first time, then starts or applies changes        |
| `npm run server:stop`              | Stops the server and keeps all data                            |
| `npm run server:backup`            | Saves a copy of the database now                               |
| `npm run server:restore -- <name>` | Replaces the data with a backup, after saving the current data |

## Install

1. Install Docker Desktop and set it to start when you sign in. The server then comes back by itself after a restart.
2. Run `npm run server`. The first run downloads the images and creates `server/.env` with a new database password.
3. Copy `server/.env` somewhere safe. The database can't be opened without its password.
4. On every machine that runs production workers, copy the repo's `.env.example` to `.env`. Set `TEMPORAL_ADDRESS` to this machine, such as `my-server.local:7233`, and `OUTPUT_ROOT_PATH` to the folder that `npm run submit` should suggest.

The web UI is at http://localhost:8080. The server has no sign-in, so keep it on your home network and never open its ports to the internet.

To change ports or the backup folder, edit `server/.env` and run `npm run server` again.

## Replace another Temporal server

1. Finish or cancel every job on the old server, then stop your workers.
2. Stop the old server without deleting its containers or volumes, for example with `docker compose stop` in its folder. Both use port 7233, so only one can run.
3. Run `npm run server`, then start your workers with `npm run worker`. Job history starts empty.
4. Keep the old server's data until you're happy with the new one.

## Back up and restore

A backup is saved every day, and the newest 14 are kept in `server/backups/`. That folder is on the same drive as the database, so set `BACKUP_PATH` in `server/.env` to another drive if you can.

`npm run server` shows the last backup, and warns if none was saved in the last day. Docker Desktop then also marks the backup container as unhealthy. If the backup drive wasn't connected when the Mac started, connect it and run `npm run server` again.

To restore, on this machine or a clean install:

1. On a clean install, copy your saved `.env` to `server/.env`, run `npm run server` once, and copy the backup's folder into the folder that `BACKUP_PATH` names, which is `server/backups/` unless you changed it.
2. Run `npm run server:stop`.
3. Run `npm run server:restore -- 2026-12-31T04-00-00Z`, with the name of your backup's folder.
4. Run `npm run server`.

The current data is replaced only once the whole backup has been read. If the current data is too damaged to save first, add `--discard-current` to the restore command.

## Upgrade

Temporal supports upgrading [one minor version at a time](https://docs.temporal.io/self-hosted-guide/upgrade-server), such as 1.32 to 1.33.

1. Read the [release notes](https://github.com/temporalio/temporal/releases), then change the version of both `temporalio/server` and `temporalio/admin-tools` in `compose.yaml`. They must match.
2. Test it with the Orchestrator on another machine.
3. On the server, pull the change, run `npm run server:backup`, then `npm run server`. This also updates the database structure.

Check for new releases every few months. A new major Postgres version can't open the old database. To move to one:

1. Run `npm run server:backup`, and copy the backup and `server/.env` somewhere safe.
2. In `server/`, run `docker compose down --volumes`. This deletes the old database.
3. Change the version of both `postgres` images in `compose.yaml`, then run `npm run server` and restore the backup as above.

`NUM_HISTORY_SHARDS` can't be changed after the first start.
