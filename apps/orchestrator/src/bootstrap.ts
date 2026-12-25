import { ConsoleLogger, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { writeSync } from 'node:fs';
import { startupFailure } from './startup-failure';

export async function startOrchestrator(
  appModule: Type<unknown>,
  port: number | string
) {
  try {
    // Nest logs initialization and bind exceptions before rejecting. Disable
    // its logger until listen succeeds. Buffering would replay those details.
    const app = await NestFactory.create(appModule, {
      abortOnError: false,
      logger: false,
    });
    app.enableShutdownHooks();
    await app.listen(port);
    app.useLogger(new ConsoleLogger());
    console.log('Orchestrator health check listening');
    return app;
  } catch (error) {
    // Failed hooks may leave handles open. Exit so PM2 retries initialization.
    try {
      // process.exit can discard buffered stderr writes to PM2's pipe.
      writeSync(2, `Orchestrator startup failed ${startupFailure(error)}\n`);
    } catch {
      // Even a closed stderr must not prevent the supervisor from retrying.
    }
    process.exit(1);
  }
}
