#!/bin/sh
set -eu

worker=./dist/apps/orchestrator/src/main.js
if [ ! -r "$worker" ] || [ ! -r ./load-env.cjs ]; then
  echo "Missing orchestrator build or environment loader" >&2
  exit 1
fi

# Start a cold daemon before requesting IDs so the banner stays out of stdout.
pm2 ping >/dev/null
ids=$(pm2 id orchestrator --no-color)
if [ "$ids" != '[]' ]; then
  # PM2 versions use either a process snapshot or a per-parent lookup.
  # Both must find this shell under its parent before we retire pnpm.
  if ! snapshot=$(ps -e -o pid=,ppid= 2>/dev/null) ||
     ! printf '%s\n' "$snapshot" | grep -Eq "^[[:space:]]*$$[[:space:]]+${PPID}[[:space:]]*$" ||
     ! children=$(ps -o pid --no-headers --ppid "$PPID" 2>/dev/null) ||
     ! printf '%s\n' "$children" | grep -Eq "^[[:space:]]*$$[[:space:]]*$"; then
    echo "Cannot verify PM2 process-tree lookup. Recreate the Postiz container." >&2
    exit 1
  fi
  # PM2 matches scripts by path. Retire the old pnpm entry before starting
  # main.js, and stop the rollout if PM2 cannot remove it.
  pm2 delete orchestrator
fi

exec pm2 start "$worker" --name orchestrator \
  --node-args="--experimental-require-module --require=./load-env.cjs" \
  --restart-delay 5000 --kill-timeout 35000
