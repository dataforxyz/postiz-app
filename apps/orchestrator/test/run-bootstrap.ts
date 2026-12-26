import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { rootCertificates } from 'node:tls';

// The repository supports Node 22.12, before the Linux PM2 launcher's
// process.execve API was available. Keep readiness tests independent of it.
export const itWithExecve =
  process.platform === 'linux' &&
  'execve' in process &&
  typeof process.execve === 'function'
    ? it
    : it.skip;

// Run Nest's actual exception handler and HTTP error listener in a separate
// process so we can inspect both streams, including logs before the catch.
export function runBootstrap(
  scenario: 'config' | 'load' | 'init' | 'bind' | 'buffered' | 'success' | 'tls'
) {
  const app = resolve(__dirname, '..');
  const launcher = `
    process.chdir(process.argv[2]);
    if (process.argv[1] === 'config') {
      require('dotenv-expand').expand = () => { throw new Error('private-config-detail'); };
    }
    require('./launch.cjs');
  `;
  const script = `
    const fromApp = require('node:module').createRequire(process.env.TS_NODE_PROJECT);
    fromApp('ts-node/register/transpile-only');
    const { Module, Logger } = fromApp('@nestjs/common');
    const { Server } = require('node:http');
    const { startOrchestrator } = fromApp('./src/bootstrap');
    const scenario = ${JSON.stringify(scenario)};
    class TestModule {}
    Module({
      providers: [{
        provide: 'test-service',
        useFactory() {
          if (scenario === 'buffered') {
            process.stderr.cork();
            throw new Error('private-buffered-detail');
          }
          if (scenario === 'init') throw new Error('private-init-detail');
          return {};
        },
      }],
    })(TestModule);
    if (scenario === 'bind') {
      Server.prototype.listen = function () {
        this.emit('error', Object.assign(new Error('private-bind-detail'), {
          code: 'EADDRINUSE',
        }));
      };
    }
    startOrchestrator(async () => {
      if (scenario === 'load') throw new Error('private-import-detail');
      if (scenario === 'success') {
        require('node:assert/strict').equal(process.env.TEMPORAL_API_KEY, 'abc$def');
        console.log(process.env.TEMPORAL_ADDRESS);
      }
      return TestModule;
    }).then(async (app) => {
      Logger.log('runtime-logging-restored');
      await app.close();
    });
  `;
  const root = mkdtempSync(resolve(tmpdir(), 'orchestrator-'));
  const cwd = resolve(root, 'apps/orchestrator');
  try {
    const dist = resolve(cwd, 'dist/apps/orchestrator/src');
    mkdirSync(dist, { recursive: true });
    if (scenario === 'tls') {
      writeFileSync(resolve(root, 'ca.pem'), rootCertificates[0]);
      writeFileSync(
        resolve(root, '.env'),
        'NODE_EXTRA_CA_CERTS=../../ca.pem\n'
      );
      writeFileSync(
        resolve(dist, 'main.js'),
        `
        const tls = require('node:tls');
        const { X509Certificate } = require('node:crypto');
        const expected = new X509Certificate(tls.rootCertificates[0]);
        const actual = new X509Certificate(tls.getCACertificates('extra')[0]);
        require('node:assert/strict').equal(actual.fingerprint256, expected.fingerprint256);
        console.log(process.pid);
      `
      );
    } else {
      writeFileSync(resolve(dist, 'main.js'), script);
    }
    const result = spawnSync(
      process.execPath,
      ['-e', launcher, scenario, cwd],
      {
        cwd: app,
        encoding: 'utf8',
        timeout: 15000,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          TS_NODE_PROJECT: resolve(app, 'tsconfig.json'),
          ORCHESTRATOR_PORT: '0',
          // dotenv-cli expects literal dollar signs to be escaped.
          TEMPORAL_API_KEY: 'abc\\$def',
          TEMPORAL_HOST: 'temporal.test',
          TEMPORAL_ADDRESS: '${TEMPORAL_HOST}:7233',
        },
      }
    );
    if (result.error) throw result.error;
    return {
      pid: result.pid,
      status: result.status,
      output: result.stdout + result.stderr,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
