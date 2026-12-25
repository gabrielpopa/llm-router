#!/bin/sh
# Run from user cron at boot and every minute. The running process holds the lock.
set -eu
umask 077
cd "$HOME/router"
exec 9>.router.lock
flock -n 9 || exit 0
echo "$$" >router.pid
exec "$HOME/.local/bin/node" --env-file=.env router.mjs --monitor >>router.log 2>&1
