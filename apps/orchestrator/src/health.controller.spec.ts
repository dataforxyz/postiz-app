import { NativeConnection } from '@temporalio/worker';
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

jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  socialIntegrationList: [{ identifier: 'facebook' }],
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
  const describeNamespace = jest.fn();
  const client = {
    workflowService: { describeNamespace },
    options: { namespace: 'test' },
    withDeadline: (_deadline: number, run: () => unknown) => run(),
  };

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
    const res = await check({ facebook: true });
    expect(describeNamespace).toHaveBeenCalledWith({ namespace: 'test' });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ status: 'ok' });
  });
});
