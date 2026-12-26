import { runBootstrap } from './run-bootstrap';

it('expands inherited references without .env before loading the app and restores logging', () => {
  const { status, output } = runBootstrap('success');
  expect(status).toBe(0);
  expect(output).toContain('temporal.test:7233');
  expect(output).toContain('runtime-logging-restored');
});
