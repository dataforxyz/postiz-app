#!/bin/sh
set -eu

# Removing the old pnpm entry cannot retire an already detached worker.
# Only register on a clean daemon, including before the root PM2 cleanup.
pm2 ping >/dev/null
ids=$(pm2 id orchestrator --no-color)
if [ "$ids" != '[]' ]; then
  echo "Orchestrator already registered. Recreate the Postiz container for upgrades." >&2
  exit 1
fi
if [ "${1:-}" = --check ]; then
  exit 0
fi

exec pm2 start ./dist/apps/orchestrator/src/main.js --name orchestrator \
  --node-args="--experimental-require-module" \
  --restart-delay 5000 --kill-timeout 35000
