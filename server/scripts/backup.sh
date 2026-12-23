#!/bin/bash
# backup.sh schedule        save a backup every day
# backup.sh now             save a backup now
# backup.sh status          show the last backup, and fail if it is too old
# backup.sh restore <name> [--discard-current]
#                           replace the databases with a backup
set -euo pipefail

BACKUPS=/backups
DATABASES=(temporal temporal_visibility)
NAME_PATTERN='20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*Z'
DAY_IN_MINUTES=1430
TOO_OLD_IN_MINUTES=1560
# Leaves out notes such as "does not exist, skipping", which look like trouble in a restore.
export PGOPTIONS='--client-min-messages=warning'

# Zero would delete every backup.
if ! [[ $BACKUPS_TO_KEEP =~ ^[1-9][0-9]*$ ]]; then
    echo "BACKUPS_TO_KEEP in server/.env must be a whole number, 1 or more, and is \"$BACKUPS_TO_KEEP\"" >&2
    exit 1
fi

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

# Goes by when each one was saved. The name can be wrong, such as after the clock was.
has_backup_since() {
    [[ -n $(find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d -name "$NAME_PATTERN" -mmin "-$1" ! -newermt 'now + 5 minutes') ]]
}

status() {
    local newest
    newest=$(list | tail -n 1)
    echo "Last backup: ${newest:-none yet}"
    if ! has_backup_since "$TOO_OLD_IN_MINUTES"; then
        [[ -z $newest ]] || echo 'WARNING: no backup was saved in the last day. "npm run server:backup" shows why.' >&2
        return 1
    fi
}

prune() {
    list | head -n "-$BACKUPS_TO_KEEP" | while read -r name; do
        rm -rf "${BACKUPS:?}/$name"
        echo "Removed old backup $name"
    done
}

restore() {
    local name=${1:-} option=${2:-} database
    if [[ -n $option && $option != --discard-current ]]; then
        echo "Unknown option \"$option\"" >&2
        exit 1
    fi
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
    if [[ $option != --discard-current ]]; then
        echo 'Saving the current data first'
        if ! save; then
            echo 'Nothing was changed, because the current data could not be saved.' >&2
            echo "If it is beyond saving, replace it with: npm run server:restore -- $name --discard-current" >&2
            exit 1
        fi
    fi
    # The current databases stay in place until the whole backup has been read.
    for database in "${DATABASES[@]}"; do
        dropdb --if-exists "${database}_restored"
        createdb "${database}_restored"
        pg_restore --exit-on-error --dbname="${database}_restored" "$BACKUPS/$name/$database.dump"
    done
    for database in "${DATABASES[@]}"; do
        dropdb --if-exists "$database"
        psql -d postgres -qc "ALTER DATABASE ${database}_restored RENAME TO $database"
    done
    echo "Restored backup $name"
}

case ${1:-} in
    schedule)
        while true; do
            if ! has_backup_since "$DAY_IN_MINUTES"; then
                if save; then prune; else echo 'Backup failed. Trying again in 10 minutes.' >&2; fi
            fi
            sleep 600
        done
        ;;
    now)
        save
        prune
        ;;
    status) status ;;
    restore) restore "${@:2}" ;;
    *)
        echo 'usage: backup.sh schedule | now | status | restore <name> [--discard-current]' >&2
        exit 1
        ;;
esac
