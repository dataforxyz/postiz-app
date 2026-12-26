import { runBootstrap } from './run-bootstrap';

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
});
