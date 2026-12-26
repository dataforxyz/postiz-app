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
  # Without ps, PM2 can kill pnpm but leave its child polling and listening.
  if ! ps -e -o pid=,ppid= >/dev/null 2>&1; then
    echo "PM2 needs ps to replace the orchestrator process tree. Recreate the Postiz container." >&2
    exit 1
  fi
  # PM2 matches scripts by path. Retire the old pnpm entry before starting
  # main.js, and stop the rollout if PM2 cannot remove it.
  pm2 delete orchestrator
fi

exec pm2 start "$worker" --name orchestrator \
  --node-args="--experimental-require-module --require=./load-env.cjs" \
  --restart-delay 5000 --kill-timeout 35000
