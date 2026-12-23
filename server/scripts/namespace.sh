#!/bin/sh
set -eu

attempt=1
until temporal operator cluster health >/dev/null 2>&1; do
    if [ "$attempt" -ge 60 ]; then
        echo 'Temporal did not become ready' >&2
        exit 1
    fi
    attempt=$((attempt + 1))
    sleep 2
done

if temporal operator namespace describe --namespace default >/dev/null 2>&1; then
    temporal operator namespace update --namespace default --retention "$RETENTION"
else
    temporal operator namespace create --namespace default --retention "$RETENTION"
fi
echo "Finished jobs are kept for $RETENTION"
