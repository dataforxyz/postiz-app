#!/bin/sh
set -eu

if ! node -e 'process.exit(typeof process.execve === "function" ? 0 : 1)'; then
  echo "PM2 worker startup requires Node.js with process.execve (Linux Node 22.15+)." >&2
  exit 1
fi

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

if [ ! -r ./dist/apps/orchestrator/src/main.js ]; then
  echo "Missing orchestrator build" >&2
  exit 1
fi

exec pm2 start ./launch.cjs --name orchestrator \
  --restart-delay 5000 --kill-timeout 35000
