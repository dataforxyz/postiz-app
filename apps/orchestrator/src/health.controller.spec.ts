import { Client } from '@temporalio/client';
import { NativeConnection, TransportError } from '@temporalio/worker';
import {
  TEMPORAL_MODULE_OPTIONS,
  TemporalDiscoveryService,
  TemporalOptions,
  TemporalService,
  TemporalWorkerManagerService,
} from 'nestjs-temporal-core';
import type { Response } from 'express';
import { getTemporalModule } from '@gitroom/nestjs-libraries/temporal/temporal.module';
import { HealthController } from './health.controller';
import { startupFailure } from './startup-failure';

jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  socialIntegrationList: [
    { identifier: 'facebook', maxConcurrentJob: 5 },
    { identifier: 'facebook-page' },
    { identifier: 'example' },
    { identifier: 'excluded' },
  ],
}));

function options(isWorker: boolean): TemporalOptions {
  const registration = getTemporalModule(isWorker, 'workflows', []);
  const provider = registration.providers.find(
    (p) => 'provide' in p && p.provide === TEMPORAL_MODULE_OPTIONS
  );
  if (!provider || !('useValue' in provider))
    throw new Error('Missing options');
  return provider.useValue;
}

describe('Temporal startup', () => {
  afterEach(() => jest.restoreAllMocks());

  it('registers workflow code only on main and divides capped provider queues independently of email rates', () => {
    const original = process.env;
    process.env = {
      ...original,
      EXCLUDE_QUEUE: ' excluded ',
      WORKER_CONCURRENCY_DIVIDER: '2',
    };
    try {
      const workers = options(true).workers!;
      expect(workers.map((w) => w.taskQueue)).toEqual([
        'main',
        'facebook',
        'example',
        'email',
        'email-bulk',
      ]);
      expect(
        workers.filter((w) => w.workflowsPath).map((w) => w.taskQueue)
      ).toEqual(['main']);
      const byQueue = (name: string) =>
        workers.find((w) => w.taskQueue === name)!.workerOptions;
      expect(byQueue('facebook')).toMatchObject({
        maxConcurrentActivityTaskExecutions: 2,
        maxHeartbeatThrottleInterval: '15s',
      });
      expect(byQueue('main')).not.toHaveProperty(
        'maxConcurrentActivityTaskExecutions'
      );
      expect(byQueue('example')).not.toHaveProperty(
        'maxConcurrentActivityTaskExecutions'
      );
      expect(byQueue('email')).toMatchObject({
        maxTaskQueueActivitiesPerSecond: 3,
      });
      expect(byQueue('email-bulk')).toMatchObject({
        maxTaskQueueActivitiesPerSecond: 2,
      });
    } finally {
      process.env = original;
    }
  });

  it('rejects worker initialization when Temporal refuses the connection', async () => {
    const failure = new Error('connection refused');
    jest.spyOn(NativeConnection, 'connect').mockRejectedValue(failure);
    const manager = new TemporalWorkerManagerService(
      {} as TemporalDiscoveryService,
      { ...options(true), enableLogger: false },
      null
    );
    await expect(manager.onModuleInit()).rejects.toBe(failure);
  });

  it('leaves the client-only backend configuration unchanged', () => {
    expect(options(false).allowConnectionFailure).toBeUndefined();
    expect(options(false).workers).toBeUndefined();
  });
});

describe('Orchestrator readiness', () => {
  // Exercise the SDK's real deadline handling, stubbing only the network call.
  const client = new Client({ namespace: 'test' });
  const describeNamespace = jest.fn();
  client.workflowService.describeNamespace = describeNamespace;
  afterAll(() => client.connection.close());

  async function check(health: Record<string, boolean>, connected = true) {
    const workers = new Map(
      Object.entries(health).map(([queue, isHealthy]) => [queue, { isHealthy }])
    );
    const controller = new HealthController({
      getAllWorkers: () => ({ workers }),
      client: { getRawClient: () => (connected ? client : null) },
    } as unknown as TemporalService);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.getHealthStatus(res as unknown as Response);
    return res;
  }

  beforeEach(() => describeNamespace.mockReset());

  it('fails with no pollers even when the namespace is reachable', async () => {
    expect((await check({})).status).toHaveBeenCalledWith(500);
    expect(describeNamespace).not.toHaveBeenCalled();
  });

  it('fails if a provider worker stopped', async () => {
    expect(
      (await check({ main: true, facebook: false })).status
    ).toHaveBeenCalledWith(500);
  });

  it('fails if the client is unavailable or the namespace cannot be reached', async () => {
    expect((await check({ main: true }, false)).status).toHaveBeenCalledWith(
      500
    );
    describeNamespace.mockRejectedValueOnce(new Error('unreachable'));
    expect((await check({ main: true })).status).toHaveBeenCalledWith(500);
  });

  it('accepts a healthy split worker without a local main queue', async () => {
    const deadline = jest.spyOn(client.connection, 'withDeadline');
    const res = await check({ facebook: true });
    expect(deadline).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Function)
    );
    expect(describeNamespace).toHaveBeenCalledWith({ namespace: 'test' });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ status: 'ok' });
  });
});

describe('Startup diagnostics', () => {
  it('distinguishes Temporal and port failures without exposing error messages', () => {
    expect(
      startupFailure(new TransportError('sensitive connection details'))
    ).toBe('Temporal transport failure');
    expect(
      startupFailure(
        Object.assign(new Error('private hostname'), { code: 'EADDRINUSE' })
      )
    ).toBe('EADDRINUSE');
  });

  it('drops untrusted error fields and non-error rejections', () => {
    for (const error of [
      Object.assign(new Error('private message'), { code: 'private value' }),
      'private rejection',
      null,
    ]) {
      expect(startupFailure(error)).toBe(
        'Nest application initialization failed'
      );
    }
  });
});
