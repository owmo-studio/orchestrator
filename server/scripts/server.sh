#!/bin/bash
# Used by the npm run server commands.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! docker info >/dev/null 2>&1; then
    echo "Docker isn't running. Start Docker Desktop, then try again." >&2
    exit 1
fi

# Docker can't see that a file a container uses has changed, so compose.yaml adds these to the containers.
SETTINGS_VERSION=$(cksum <settings.yaml)
SCRIPTS_VERSION=$(cat scripts/*.sh | cksum)
export SETTINGS_VERSION SCRIPTS_VERSION

create_env() {
    [[ -f .env ]] && return
    if docker volume inspect orchestrator-server-database >/dev/null 2>&1; then
        echo 'server/.env is missing, but the database already exists and needs its password.' >&2
        echo 'Put the original .env back, then try again.' >&2
        exit 1
    fi
    (umask 077 && sed "s/^POSTGRES_PASSWORD=$/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env.example >.env)
    echo 'Created server/.env with a new database password. Keep a copy of it with your backups.'
}

case ${1:-} in
    start)
        create_env
        docker compose up --detach --remove-orphans
        echo "Temporal: port $(docker compose port temporal 7233 | sed 's/.*://')"
        echo "Web UI:   http://localhost:$(docker compose port ui 8080 | sed 's/.*://')"
        docker compose run --rm --no-deps backup status || true
        ;;
    stop)
        docker compose stop
        echo 'Stopped. All data is kept.'
        ;;
    backup) docker compose run --rm --no-deps backup now ;;
    restore) docker compose up --detach --wait postgres && docker compose run --rm --no-deps backup restore "${@:2}" ;;
    *)
        echo 'usage: server.sh start | stop | backup | restore <name> [--discard-current]' >&2
        exit 1
        ;;
esac
