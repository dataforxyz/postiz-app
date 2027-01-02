jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);

import { pricing } from './pricing';
import { SubscriptionRepository } from './subscription.repository';
import { SubscriptionService } from './subscription.service';

describe('subscription upgrade behavior', () => {
  it('preserves the Juston standard monthly post allowance', () => {
    expect(pricing.STANDARD.posts_per_month).toBe(400);
  });

  it('ignores cancellations of a lifetime plan, including a concurrent conversion', async () => {
    const lifetime = { provider: 'stripe', isLifetime: true };
    const repository = {
      getSubscriptionByCustomerId: jest.fn().mockResolvedValue(lifetime),
      getOrganizationByCustomerId: jest.fn().mockResolvedValue({ id: 'org' }),
      deleteSubscriptionByCustomerId: jest.fn(),
    };
    const integrations = { getIntegrationsList: jest.fn() };
    const service = new SubscriptionService(
      repository as any,
      integrations as any,
      {} as any
    );
    await expect(
      service.deleteSubscription('customer', 'stripe')
    ).resolves.toEqual({ count: 0 });
    repository.getSubscriptionByCustomerId.mockResolvedValueOnce({
      ...lifetime,
      isLifetime: false,
    });
    await expect(
      service.deleteSubscription('customer', 'stripe')
    ).resolves.toEqual({ count: 0 });
    expect(integrations.getIntegrationsList).not.toHaveBeenCalled();
    expect(repository.deleteSubscriptionByCustomerId).not.toHaveBeenCalled();
  });

  it('excludes lifetime rows from both provider deletion queries', async () => {
    const deleteMany = jest.fn();
    const repository = new SubscriptionRepository(
      { model: { subscription: { deleteMany } } } as any,
      null,
      null,
      null,
      null,
      null,
      null,
      null
    );
    await repository.deleteSubscriptionByCustomerId('customer', 'stripe');
    await repository.deleteSubscriptionByOrgId('org', 'revenuecat');
    expect(deleteMany.mock.calls.map(([arg]) => arg.where)).toEqual([
      {
        provider: 'stripe',
        isLifetime: false,
        organization: { paymentId: 'customer' },
      },
      { provider: 'revenuecat', isLifetime: false, organizationId: 'org' },
    ]);
  });

  it.each(['customer', 'org'])(
    'keeps intentionally disabled channels disabled after a %s upgrade',
    async (path) => {
      const repository = {
        getOrganizationByCustomerId: jest
          .fn()
          .mockResolvedValue({ id: 'org-1' }),
        getSubscriptionByCustomerId: jest.fn().mockResolvedValue({
          subscriptionTier: 'STANDARD',
          totalChannels: 5,
        }),
        getSubscriptionByOrgId: jest.fn().mockResolvedValue({
          subscriptionTier: 'STANDARD',
          totalChannels: 5,
        }),
      };
      const integrations = {
        getIntegrationsList: jest.fn().mockResolvedValue([
          { id: 'enabled-1', disabled: false },
          { id: 'disabled-on-purpose', disabled: true },
        ]),
        enableAllIntegrations: jest.fn().mockResolvedValue(undefined),
        disableIntegrations: jest.fn(),
        changeActiveCron: jest.fn(),
      };
      const organizations = {
        disableOrEnableNonSuperAdminUsers: jest.fn(),
      };
      const service = new SubscriptionService(
        repository as any,
        integrations as any,
        organizations as any
      );

      await expect(
        path === 'org'
          ? service.modifySubscriptionByOrg('org-1', 10, 'TEAM')
          : service.modifySubscription('customer-1', 10, 'TEAM')
      ).resolves.toBe(true);

      expect(integrations.enableAllIntegrations).not.toHaveBeenCalled();
      expect(integrations.disableIntegrations).not.toHaveBeenCalled();
    }
  );
});
