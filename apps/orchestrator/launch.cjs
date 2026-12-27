const { writeSync } = require('node:fs');

try {
  // Match dotenv-cli, including references inherited from the container.
  require('dotenv').config({ path: '../../.env' });
  require('dotenv-expand').expand({ parsed: process.env });

  // Node reads settings such as NODE_EXTRA_CA_CERTS before loading JS.
  // Replace the launcher so PM2 still owns the worker PID on every retry.
  process.execve(process.execPath, [
    process.execPath,
    '--experimental-require-module',
    './dist/apps/orchestrator/src/main.js',
  ]);
} catch {
  try {
    writeSync(2, 'Orchestrator startup failed Worker initialization failed\n');
  } finally {
    process.exit(1);
  }
}
