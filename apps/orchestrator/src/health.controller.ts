import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { TemporalService } from 'nestjs-temporal-core';

@Controller('health')
export class HealthController {
  constructor(private readonly temporal: TemporalService) {}

  @Get('/status')
  async getHealthStatus(@Res() res: Response) {
    try {
      const workers = this.temporal.getAllWorkers()?.workers;
      const client = this.temporal.client.getRawClient();
      if (
        !client ||
        !workers?.size ||
        Array.from(workers.values()).some((worker) => !worker.isHealthy)
      ) {
        return res.status(500).json({ status: 'error' });
      }

      await client.withDeadline(Date.now() + 10000, () =>
        client.workflowService.describeNamespace({
          namespace: client.options.namespace,
        })
      );
      return res.status(200).json({ status: 'ok' });
    } catch {
      return res.status(500).json({ status: 'error' });
    }
  }
}
