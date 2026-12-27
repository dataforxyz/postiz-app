import { startOrchestrator } from './bootstrap';

void startOrchestrator(async () => {
  const { initializeSentry } = await import(
    '../../../libraries/nestjs-libraries/src/sentry/initialize.sentry'
  );
  initializeSentry('orchestrator', true);
  await import('source-map-support/register');
  const { default: dayjs } = await import('dayjs');
  const { default: utc } = await import('dayjs/plugin/utc');
  dayjs.extend(utc);
  const dns = await import('node:dns');
  dns.setDefaultResultOrder('ipv4first');
  return (await import('./app.module')).AppModule;
});
