import { itWithExecve, runBootstrap } from './run-bootstrap';

itWithExecve(
  'expands inherited references, preserves escaped dollars and restores logging',
  () => {
    const { status, output } = runBootstrap('success');
    expect(status).toBe(0);
    expect(output).toContain('temporal.test:7233');
    expect(output).toContain('runtime-logging-restored');
  }
);
