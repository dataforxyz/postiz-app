import 'reflect-metadata';

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { RevenueCatProvider } from '@gitroom/nestjs-libraries/services/payment/providers/revenuecat.provider';
import { PaymentService } from '@gitroom/nestjs-libraries/services/payment/payment.service';
import { PaymentController } from './payment.controller';
import { StripeController } from './stripe.controller';

describe('payment webhook acknowledgments', () => {
  const repository = {
    getSubscriptionByOrgId: jest.fn(),
    getSubscriptionByCustomerId: jest.fn(),
    getOrganizationByCustomerId: jest.fn().mockResolvedValue({ id: 'org' }),
    createOrUpdateSubscription: jest.fn(),
  };
  const integrations = { getIntegrationsList: jest.fn() };
  const orgs = {
    getOrgById: jest.fn().mockResolvedValue({ id: 'org' }),
    disableOrEnableNonSuperAdminUsers: jest.fn(),
  };
  const subscriptions = new SubscriptionService(
    repository as any,
    integrations as any,
    orgs as any
  );
  const mobile = new RevenueCatProvider(subscriptions, orgs as any);
  const web = {
    validateWebhook: jest.fn(),
    processWebhook: () =>
      subscriptions.createOrUpdateSubscription(
        'stripe',
        false,
        'sub',
        'customer',
        5,
        'STANDARD',
        'MONTHLY',
        null
      ),
  };
  const payment = new PaymentService(
    {
      getProvider: (name: string) => (name === 'revenuecat' ? mobile : web),
    } as any,
    subscriptions
  );
  const previous = process.env.REVENUECAT_WEBHOOK_SECRET;
  let app: INestApplication;
  let baseUrl: string;
  const post = (path: string, authorization = 'contract') =>
    fetch(baseUrl + path, {
      method: 'POST',
      headers: { authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: { type: 'RENEWAL', app_user_id: 'org' } }),
    });

  beforeAll(async () => {
    process.env.REVENUECAT_WEBHOOK_SECRET = 'contract';
    jest.spyOn(mobile as any, 'getActiveSubscription').mockResolvedValue({
      productId: 'com.fixture.standard.monthly',
      subscription: { period_type: 'normal' },
    });
    const testingModule = await Test.createTestingModule({
      controllers: [PaymentController, StripeController],
      providers: [{ provide: PaymentService, useValue: payment }],
    }).compile();
    app = testingModule.createNestApplication({ rawBody: true });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    integrations.getIntegrationsList.mockResolvedValue([]);
    repository.getSubscriptionByOrgId.mockResolvedValue(null);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (previous === undefined) delete process.env.REVENUECAT_WEBHOOK_SECRET;
    else process.env.REVENUECAT_WEBHOOK_SECRET = previous;
    jest.restoreAllMocks();
  });

  it.each(['/payment/revenuecat', '/payment/stripe', '/stripe'])(
    'asks for a retry after a failed entitlement update at %s, then acknowledges success',
    async (path) => {
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        integrations.getIntegrationsList.mockRejectedValueOnce(
          new Error('transient DB failure')
        );
        const failed = await post(path);
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({ retry: true });
        expect(logged).toHaveBeenCalled();
        expect(repository.createOrUpdateSubscription).not.toHaveBeenCalled();
        const retried = await post(path);
        expect(retried.status).toBe(201);
        expect(repository.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
      } finally {
        logged.mockRestore();
      }
    }
  );

  it('does not retry a protected lifetime subscription or turn invalid authentication into a service error', async () => {
    repository.getSubscriptionByOrgId.mockResolvedValue({
      provider: 'revenuecat',
      isLifetime: true,
    });
    expect((await post('/payment/revenuecat')).status).toBe(201);
    expect((await post('/payment/revenuecat', 'wrong')).status).toBe(401);
    expect(integrations.getIntegrationsList).not.toHaveBeenCalled();
    expect(repository.createOrUpdateSubscription).not.toHaveBeenCalled();
  });
});
