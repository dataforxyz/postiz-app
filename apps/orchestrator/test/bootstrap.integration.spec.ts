import { itWithExecve, runBootstrap } from './run-bootstrap';

describe('Orchestrator startup logs', () => {
  itWithExecve.each([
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
});

itWithExecve(
  'loads extra CAs from .env before Node starts under the supervised PID',
  () => {
    const { pid, status, output } = runBootstrap('tls');
    expect(status).toBe(0);
    expect(output.trim()).toBe(String(pid));
  }
);
