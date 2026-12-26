import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// Run Nest's actual exception handler and HTTP error listener in a separate
// process so we can inspect both streams, including logs before the catch.
function runBootstrap(
  scenario: 'config' | 'load' | 'init' | 'bind' | 'buffered' | 'success'
) {
  const script = `
    const { Module, Logger } = require('@nestjs/common');
    const { Server } = require('node:http');
    const { startOrchestrator } = require('./src/bootstrap');
    process.chdir(process.argv[2]);
    if (process.argv[1] === 'config') {
      require('dotenv-expand').expand = () => { throw new Error('private-config-detail'); };
    }
    class TestModule {}
    Module({
      providers: [{
        provide: 'test-service',
        useFactory() {
          if (process.argv[1] === 'buffered') {
            process.stderr.cork();
            throw new Error('private-buffered-detail');
          }
          if (process.argv[1] === 'init') throw new Error('private-init-detail');
          return {};
        },
      }],
    })(TestModule);
    if (process.argv[1] === 'bind') {
      Server.prototype.listen = function () {
        this.emit('error', Object.assign(new Error('private-bind-detail'), {
          code: 'EADDRINUSE',
        }));
      };
    }
    startOrchestrator(async () => {
      if (process.argv[1] === 'load') throw new Error('private-import-detail');
      if (process.argv[1] === 'success') console.log(process.env.TEMPORAL_ADDRESS);
      return TestModule;
    }).then(async (app) => {
      Logger.log('runtime-logging-restored');
      await app.close();
    });
  `;
  const root = mkdtempSync(resolve(tmpdir(), 'orchestrator-'));
  const cwd = resolve(root, 'apps/orchestrator');
  try {
    mkdirSync(cwd, { recursive: true });
    const result = spawnSync(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-e', script, scenario, cwd],
      {
        cwd: resolve(__dirname, '..'),
        encoding: 'utf8',
        timeout: 15000,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          ORCHESTRATOR_PORT: '0',
          TEMPORAL_HOST: 'temporal.test',
          TEMPORAL_ADDRESS: '${TEMPORAL_HOST}:7233',
        },
      }
    );
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('Orchestrator startup logs', () => {
  it.each([
    ['config', 'Worker initialization failed'],
    ['load', 'Worker initialization failed'],
    ['init', 'Nest application initialization failed'],
    ['bind', 'EADDRINUSE'],
    ['buffered', 'Nest application initialization failed'],
  ] as const)(
    'reports only the safe cause on %s failure',
    (scenario, cause) => {
      const { status, output } = runBootstrap(scenario);
      expect(status).toBe(1);
      expect(output.trim()).toBe('Orchestrator startup failed ' + cause);
    }
  );

  it('expands inherited references without .env before loading the app and restores logging', () => {
    const { status, output } = runBootstrap('success');
    expect(status).toBe(0);
    expect(output).toContain('temporal.test:7233');
    expect(output).toContain('runtime-logging-restored');
  });
});
