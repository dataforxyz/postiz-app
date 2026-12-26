import type { Type } from '@nestjs/common';
import { writeSync } from 'node:fs';

export async function startOrchestrator(
  loadApplication: () => Promise<Type<unknown>>
) {
  let describeFailure: ((error: unknown) => string) | undefined;
  try {
    // Match dotenv-cli on every attempt, including references inherited
    // from the container when there is no .env file.
    (await import('dotenv')).config({ path: '../../.env' });
    (await import('dotenv-expand')).expand({ parsed: process.env });

    const appModule = await loadApplication();
    const { ConsoleLogger } = await import('@nestjs/common');
    const { NestFactory } = await import('@nestjs/core');
    const { startupFailure } = await import('./startup-failure');
    describeFailure = startupFailure;
    // Nest logs initialization and bind exceptions before rejecting. Disable
    // its logger until listen succeeds. Buffering would replay those details.
    const app = await NestFactory.create(appModule, {
      abortOnError: false,
      logger: false,
    });
    app.enableShutdownHooks();
    await app.listen(process.env.ORCHESTRATOR_PORT || 3002);
    app.useLogger(new ConsoleLogger());
    console.log('Orchestrator health check listening');
    return app;
  } catch (error) {
    // Failed hooks may leave handles open. Exit so PM2 retries initialization.
    try {
      // process.exit can discard buffered stderr writes to PM2's pipe.
      const cause = describeFailure?.(error) ?? 'Worker initialization failed';
      writeSync(2, `Orchestrator startup failed ${cause}\n`);
    } catch {
      // Even a closed stderr must not prevent the supervisor from retrying.
    }
    process.exit(1);
  }
}
