#!/bin/bash
# backup.sh schedule        save a backup every day
# backup.sh now             save a backup now
# backup.sh restore <name>  replace the databases with a backup
set -euo pipefail

BACKUPS=/backups
DATABASES=(temporal temporal_visibility)
NAME_PATTERN='20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*Z'

# Every step is checked, because bash ignores `set -e` in a function that is used as a condition.
save() {
    local name partial database
    name=$(date -u +%Y-%m-%dT%H-%M-%SZ)
    # A backup only gets its real name once it is complete.
    partial="$BACKUPS/.partial-$name"
    rm -rf "$BACKUPS"/.partial-*
    mkdir "$partial" || return 1
    for database in "${DATABASES[@]}"; do
        pg_dump --format=custom --file="$partial/$database.dump" "$database" || return 1
        pg_restore --list "$partial/$database.dump" >/dev/null || return 1
    done
    mv "$partial" "$BACKUPS/$name" || return 1
    echo "Saved backup $name"
}

list() {
    find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d -name "$NAME_PATTERN" -exec basename {} \; | sort
}

prune() {
    list | head -n "-$BACKUPS_TO_KEEP" | while read -r name; do
        rm -rf "${BACKUPS:?}/$name"
        echo "Removed old backup $name"
    done
}

restore() {
    local name=${1:-}
    for database in "${DATABASES[@]}"; do
        if [[ -z $name || ! -f "$BACKUPS/$name/$database.dump" ]]; then
            echo "No complete backup named \"$name\". Available backups:" >&2
            list >&2
            exit 1
        fi
    done
    if [[ -n $(psql -d postgres -tAc "SELECT 1 FROM pg_stat_activity WHERE datname IN ('temporal', 'temporal_visibility') LIMIT 1") ]]; then
        echo 'The server is still running. Stop it first with "npm run server:stop".' >&2
        exit 1
    fi
    echo 'Saving the current data first'
    save
    for database in "${DATABASES[@]}"; do
        dropdb --if-exists "$database"
        createdb "$database"
        pg_restore --exit-on-error --dbname="$database" "$BACKUPS/$name/$database.dump"
    done
    echo "Restored backup $name"
}

case ${1:-} in
    schedule)
        while true; do
            newest=$(list | tail -n 1)
            if [[ -z $newest || -z $(find "$BACKUPS/$newest" -maxdepth 0 -mmin -1430) ]]; then
                if save; then prune; else echo 'Backup failed. Trying again in 10 minutes.' >&2; fi
            fi
            sleep 600
        done
        ;;
    now)
        save
        prune
        ;;
    restore) restore "${2:-}" ;;
    *)
        echo 'usage: backup.sh schedule | now | restore <name>' >&2
        exit 1
        ;;
esac
