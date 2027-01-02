jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);

import { HttpException } from '@nestjs/common';
import { RevenueCatProvider } from './revenuecat.provider';

describe('RevenueCat webhook processing', () => {
  afterEach(() => jest.restoreAllMocks());

  it('retains upstream failure propagation and accepts a successful retry', async () => {
    const provider = new RevenueCatProvider({} as any, {} as any);
    const sync = jest
      .spyOn(provider, 'syncSubscription')
      .mockRejectedValueOnce(new Error('Provider unavailable'))
      .mockResolvedValue({ active: true });
    const body = {
      event: {
        type: 'TRANSFER',
        app_user_id: 'org-failed',
        transferred_from: ['org-failed', '$RCAnonymousID:ignored'],
        transferred_to: ['org-next'],
      },
    };
    await expect(provider.processWebhook(body)).rejects.toThrow(
      'Provider unavailable'
    );
    expect(sync.mock.calls).toEqual([['org-failed']]);
    await expect(provider.processWebhook(body)).resolves.toEqual({ ok: true });
    expect(sync.mock.calls).toEqual([
      ['org-failed'],
      ['org-failed'],
      ['org-next'],
    ]);
  });

  it('continues to reject invalid webhook authentication before processing', () => {
    const provider = new RevenueCatProvider({} as any, {} as any);
    expect(() =>
      provider.validateWebhook(Buffer.from('{"event":{}}'), {
        authorization: 'invalid-disposable-secret',
      })
    ).toThrow(HttpException);
  });
});
