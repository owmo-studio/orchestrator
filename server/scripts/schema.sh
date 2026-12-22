#!/bin/sh
# Creates both databases if needed, and applies every structure update for this Temporal version.
set -eu

for database in temporal temporal_visibility; do
    case $database in
        temporal) schema=temporal ;;
        *) schema=visibility ;;
    esac
    tool="temporal-sql-tool --plugin postgres12 --ep $POSTGRES_SEEDS -p $DB_PORT -u $POSTGRES_USER --db $database"
    $tool create
    # Only an empty database needs this. It fails on one that is already set up.
    $tool setup-schema -v 0.0 2>/dev/null || echo "$database is already set up"
    $tool update-schema -d "/etc/temporal/schema/postgresql/v12/$schema/versioned"
done
