import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

// Run Nest's actual exception handler and HTTP error listener in a separate
// process so we can inspect both streams, including logs before the catch.
function runBootstrap(scenario: 'init' | 'bind' | 'buffered' | 'success') {
  const script = `
    const { Module, Logger } = require('@nestjs/common');
    const { Server } = require('node:http');
    const { startOrchestrator } = require('./src/bootstrap');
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
    startOrchestrator(TestModule, 0).then(async (app) => {
      Logger.log('runtime-logging-restored');
      await app.close();
    });
  `;
  const result = spawnSync(
    process.execPath,
    ['-r', 'ts-node/register/transpile-only', '-e', script, scenario],
    { cwd: resolve(__dirname, '..'), encoding: 'utf8', timeout: 15000 }
  );
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

describe('Orchestrator startup logs', () => {
  it.each([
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

  it('restores normal Nest logging once the listener is ready', () => {
    const { status, output } = runBootstrap('success');
    expect(status).toBe(0);
    expect(output).toContain('runtime-logging-restored');
  });
});
