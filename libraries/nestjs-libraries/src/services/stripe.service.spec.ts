import 'reflect-metadata';

jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(), set: jest.fn() },
}));
jest.mock('stripe', () =>
  jest.fn(() => ({
    subscriptions: { list: jest.fn(), cancel: jest.fn(), retrieve: jest.fn() },
    paymentMethods: { list: jest.fn(), detach: jest.fn() },
    customers: { retrieve: jest.fn() },
    paymentIntents: {
      create: jest.fn(),
      confirm: jest.fn(),
      cancel: jest.fn(),
      retrieve: jest.fn(),
    },
    charges: { list: jest.fn() },
    invoices: { retrieve: jest.fn(), list: jest.fn() },
    invoicePayments: { list: jest.fn() },
    refunds: { list: jest.fn(), create: jest.fn() },
  }))
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/users/users.service',
  () => ({ UsersService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/track/track.service', () => ({
  TrackService: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/services/attribution/attribution.service',
  () => ({ AttributionService: class {} })
);

import Stripe from 'stripe';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { StripeService } from './stripe.service';

describe('Stripe account deletion', () => {
  const stripe = (Stripe as unknown as jest.Mock).mock.results[0].value;
  const org = { getOrgById: jest.fn() };
  const subscription = {
    deleteSubscription: jest.fn(),
    deleteSubscriptionByOrgId: jest.fn(),
  };
  const service = new StripeService(
    subscription as any,
    org as any,
    null,
    null,
    null
  );
  const keys = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'] as const;
  const original = keys.map((key) => process.env[key]);

  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of keys) process.env[key] = 'mock';
    org.getOrgById.mockResolvedValue({
      paymentId: 'cus_example',
      deletedAt: new Date(),
    });
  });

  afterEach(() => {
    keys.forEach((key, i) => {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    });
  });

  it('cancels subscriptions beyond the first page even when the newest are closed', async () => {
    org.getOrgById.mockResolvedValueOnce({
      paymentId: 'cus_example',
      deletedAt: null,
    });
    const pages = async function* () {
      yield { status: 'canceled', id: 'closed' };
      yield { status: 'incomplete_expired', id: 'expired' };
      yield { status: 'active', id: 'older' };
    };
    stripe.subscriptions.list
      .mockReturnValueOnce(pages())
      .mockResolvedValueOnce({ data: [] });
    stripe.subscriptions.cancel.mockResolvedValueOnce({ status: 'canceled' });
    await service.cancelAllSubscriptions('org');
    expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('older');
    expect(subscription.deleteSubscription).toHaveBeenCalledWith(
      'cus_example',
      'stripe'
    );
  });

  it('requires confirmed cancellation on a legacy purge without triggering a plan change', async () => {
    const active = [{ id: 'still-active', status: 'active' }];
    stripe.subscriptions.list
      .mockReturnValueOnce(active)
      .mockReturnValueOnce(active)
      .mockResolvedValueOnce({ data: [] });
    stripe.subscriptions.cancel
      .mockResolvedValueOnce({ status: 'active' })
      .mockResolvedValueOnce({ status: 'canceled' });
    await expect(service.cancelAllSubscriptions('org')).rejects.toThrow(
      'did not confirm'
    );
    await service.cancelAllSubscriptions('org');
    expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
    expect(subscription.deleteSubscription).not.toHaveBeenCalled();
    expect(subscription.deleteSubscriptionByOrgId).not.toHaveBeenCalled();
  });

  it('only accepts a missing subscription when Stripe confirms customer deletion', async () => {
    const missing = async function* () {
      throw Object.assign(new Error('missing subscription'), {
        code: 'resource_missing',
      });
    };
    stripe.subscriptions.list
      .mockReturnValueOnce(missing())
      .mockReturnValueOnce(missing());
    stripe.customers.retrieve
      .mockResolvedValueOnce({ deleted: false })
      .mockResolvedValueOnce({ deleted: true });
    await expect(service.cancelAllSubscriptions('org')).rejects.toThrow(
      'missing subscription'
    );
    await expect(
      service.cancelAllSubscriptions('org')
    ).resolves.toBeUndefined();
    expect(subscription.deleteSubscription).not.toHaveBeenCalled();
  });

  it('retires a locally granted plan only in its own organization', async () => {
    org.getOrgById.mockResolvedValueOnce({ paymentId: 'local-user' });
    await service.cancelAllSubscriptions('org');
    expect(subscription.deleteSubscriptionByOrgId).toHaveBeenCalledWith(
      'org',
      'stripe'
    );
    expect(subscription.deleteSubscription).not.toHaveBeenCalled();
    expect(stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(stripe.invoices.list).not.toHaveBeenCalled();
  });

  it('detaches every page and leaves a failed cleanup retryable', async () => {
    stripe.paymentMethods.list
      .mockResolvedValueOnce({ data: [{ id: 'first' }], has_more: true })
      .mockResolvedValueOnce({ data: [{ id: 'second' }], has_more: false })
      .mockResolvedValueOnce({ data: [{ id: 'second' }], has_more: false });
    stripe.paymentMethods.detach
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce({});
    await expect(service.removePaymentMethods('org')).rejects.toThrow(
      'provider unavailable'
    );
    await service.removePaymentMethods('org');
    expect(stripe.paymentMethods.detach.mock.calls).toEqual([
      ['first'],
      ['second'],
      ['second'],
    ]);
  });

  it('keeps the customer reference on ambiguous provider errors', async () => {
    stripe.paymentMethods.list.mockRejectedValue({ code: 'resource_missing' });
    stripe.customers.retrieve
      .mockResolvedValueOnce({ deleted: false })
      .mockResolvedValueOnce({ deleted: true });
    await expect(service.removePaymentMethods('org')).rejects.toMatchObject({
      code: 'resource_missing',
    });
    await expect(service.removePaymentMethods('org')).resolves.toBeUndefined();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it('does not remove payment methods for a live org or skip a customer when unconfigured', async () => {
    org.getOrgById.mockResolvedValueOnce({
      paymentId: 'cus_example',
      deletedAt: null,
    });
    await expect(service.removePaymentMethods('org')).rejects.toThrow(
      'active organization'
    );
    delete process.env.STRIPE_SECRET_KEY;
    await expect(service.removePaymentMethods('org')).rejects.toThrow(
      'Stripe is unavailable'
    );
    await expect(service.cancelAllSubscriptions('org')).rejects.toThrow(
      'Stripe is unavailable'
    );
    expect(stripe.paymentMethods.list).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });
});

describe('Stripe trial card checks', () => {
  const stripe = (Stripe as unknown as jest.Mock).mock.results[0].value;
  const subscription = {
    createOrUpdateSubscription: jest.fn(),
    deleteSubscription: jest.fn(),
  };
  const org = { getOrgByCustomerId: jest.fn() };
  const service = new StripeService(
    subscription as any,
    org as any,
    null,
    null,
    null
  );
  const event = {
    id: 'evt_trial',
    type: 'customer.subscription.created',
    data: {
      object: {
        id: 'sub',
        created: 50,
        customer: 'cus_trial',
        status: 'active',
        metadata: {
          service: 'gitroom',
          billing: 'STANDARD',
          period: 'MONTHLY',
        },
      },
    },
  } as unknown as Stripe.CustomerSubscriptionCreatedEvent;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const saved = new Map<string, string>();
    jest
      .mocked(ioRedis.get)
      .mockImplementation(async (key) => saved.get(String(key)) || null);
    (ioRedis.set as jest.Mock).mockImplementation(async (key, value) => {
      if (saved.has(key)) return null;
      saved.set(key, value);
      return 'OK';
    });
    stripe.invoices.list.mockResolvedValue({ data: [] });
    stripe.subscriptions.retrieve.mockResolvedValue(event.data.object);
    stripe.subscriptions.list.mockResolvedValue({ data: [] });
    org.getOrgByCustomerId.mockResolvedValue({ allowTrial: true });
    stripe.paymentMethods.list.mockResolvedValue({
      data: [
        { id: 'old', created: 1 },
        { id: 'current', created: 2 },
      ],
    });
    stripe.paymentIntents.create.mockResolvedValue({
      id: 'pi',
      status: 'requires_confirmation',
    });
    stripe.paymentIntents.confirm.mockImplementation(async (id) => ({
      id,
      status: 'requires_capture',
    }));
    stripe.paymentIntents.retrieve.mockReset().mockResolvedValue({
      id: 'pi',
      status: 'requires_capture',
    });
    subscription.createOrUpdateSubscription.mockResolvedValue({ ok: true });
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    'subscription',
    'organization',
    'methods',
    'create',
    'authorize',
    'release',
  ])(
    'requests redelivery without canceling billing after a failed %s operation',
    async (operation) => {
      const calls = {
        subscription: stripe.subscriptions.retrieve,
        organization: org.getOrgByCustomerId,
        methods: stripe.paymentMethods.list,
        create: stripe.paymentIntents.create,
        authorize: stripe.paymentIntents.confirm,
        release: stripe.paymentIntents.cancel,
      };
      calls[operation].mockRejectedValueOnce(new Error('network failure'));
      await expect(service.processWebhook(event)).resolves.toMatchObject({
        ok: false,
        retry: true,
      });
      expect(console.error).toHaveBeenCalled();
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
      await expect(service.processWebhook(event)).resolves.toEqual({
        ok: true,
      });
      expect(subscription.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
      for (const [, options] of stripe.paymentIntents.create.mock.calls) {
        expect(options.idempotencyKey).toBe('trial-card-check-evt_trial');
      }
      for (const [, , options] of stripe.paymentIntents.confirm.mock.calls) {
        expect(options.idempotencyKey).toBe('trial-card-confirm-evt_trial');
      }
      for (const [, options] of stripe.paymentIntents.cancel.mock.calls) {
        expect(options.idempotencyKey).toBe('trial-card-release-evt_trial');
      }
    }
  );

  it('also retries a card lookup failure for a subscription update', async () => {
    stripe.paymentMethods.list.mockRejectedValueOnce(new Error('offline'));
    await expect(
      service.processWebhook({ ...event, type: 'customer.subscription.updated' })
    ).resolves.toEqual({ ok: false, retry: true });
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it.each([
    'customer.subscription.created',
    'customer.subscription.updated',
  ] as const)(
    'ignores stale %s deliveries after cancellation',
    async (type) => {
      stripe.paymentIntents.create.mockRejectedValueOnce(
        new Error('network failure')
      );
      await expect(
        service.processWebhook({ ...event, type })
      ).resolves.toMatchObject({ retry: true });
      stripe.subscriptions.retrieve.mockResolvedValueOnce({
        ...event.data.object,
        status: 'canceled',
      });
      await expect(service.processWebhook({ ...event, type })).resolves.toEqual(
        { ok: true }
      );
      expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
      expect(stripe.paymentIntents.create).toHaveBeenCalledTimes(1);
    }
  );

  it('finishes releasing a held card after the customer cancels without reactivating the plan', async () => {
    stripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('offline'));
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    stripe.subscriptions.retrieve.mockResolvedValueOnce({
      ...event.data.object,
      status: 'canceled',
    });
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(stripe.paymentIntents.retrieve).toHaveBeenCalledWith('pi');
    expect(stripe.paymentIntents.create).toHaveBeenCalledTimes(1);
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledTimes(2);
    expect(stripe.paymentIntents.cancel.mock.calls[0]).toEqual(
      stripe.paymentIntents.cancel.mock.calls[1]
    );
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it('records the intent before confirmation and never places an untraceable hold', async () => {
    const store = (ioRedis.set as jest.Mock).getMockImplementation();
    (ioRedis.set as jest.Mock).mockImplementation(async (...args) => {
      if (args[0].startsWith('stripe:trial-intent:'))
        throw new Error('offline');
      return store(...args);
    });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ confirm: false, capture_method: 'manual' }),
      expect.anything()
    );
    expect(stripe.paymentIntents.confirm).not.toHaveBeenCalled();
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it('releases a known hold if persisting its release failed before cancellation', async () => {
    const store = (ioRedis.set as jest.Mock).getMockImplementation();
    (ioRedis.set as jest.Mock).mockImplementation(async (...args) => {
      if (args[0].startsWith('stripe:trial-release:'))
        throw new Error('offline');
      return store(...args);
    });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    expect(stripe.paymentIntents.confirm).toHaveBeenCalledTimes(1);
    (ioRedis.set as jest.Mock).mockImplementation(store);
    stripe.subscriptions.retrieve.mockResolvedValueOnce({
      ...event.data.object,
      status: 'canceled',
    });
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(stripe.paymentIntents.confirm).toHaveBeenCalledTimes(1);
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith(
      'pi',
      expect.anything()
    );
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it('releases the original authorization before canceling a newly duplicate subscription', async () => {
    stripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('offline'));
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    stripe.subscriptions.list.mockResolvedValueOnce({
      data: [
        { ...event.data.object, id: 'older', created: 1 },
        event.data.object,
      ],
    });
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(stripe.paymentIntents.confirm).toHaveBeenCalledTimes(1);
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledTimes(2);
    expect(
      stripe.paymentIntents.cancel.mock.invocationCallOrder[1]
    ).toBeLessThan(stripe.subscriptions.cancel.mock.invocationCallOrder[0]);
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it.each([
    'customer.subscription.created',
    'customer.subscription.updated',
  ] as const)(
    'does not revive an entitlement deleted while %s checks a lost release',
    async (type) => {
      const retry = { ...event, type };
      stripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('offline'));
      await expect(service.processWebhook(retry)).resolves.toMatchObject({
        retry: true,
      });
      stripe.paymentIntents.retrieve.mockImplementationOnce(async () => {
        await service.processWebhook({
          ...event,
          id: 'evt_deleted',
          type: 'customer.subscription.deleted',
        });
        return { id: 'pi', status: 'canceled' };
      });
      await expect(service.processWebhook(retry)).resolves.toEqual({
        ok: true,
      });
      expect(subscription.deleteSubscription).toHaveBeenCalledTimes(1);
      expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
    }
  );

  it('reconciles the surviving plan when deletion overlaps a local write', async () => {
    subscription.createOrUpdateSubscription.mockImplementationOnce(async () => {
      stripe.subscriptions.list.mockResolvedValue({
        data: [
          {
            ...event.data.object,
            id: 'other',
            metadata: { ...event.data.object.metadata, billing: 'PRO' },
          },
        ],
      });
      await service.processWebhook({
        ...event,
        id: 'evt_deleted',
        type: 'customer.subscription.deleted',
      });
      return { ok: true };
    });
    await service.processWebhook(event);
    expect(
      subscription.createOrUpdateSubscription.mock.calls.map((args) => args[5])
    ).toEqual(['STANDARD', 'PRO', 'PRO']);
    expect(subscription.deleteSubscription).not.toHaveBeenCalled();
  });

  it('uses current plan metadata instead of the older event snapshot', async () => {
    stripe.subscriptions.retrieve.mockResolvedValue({
      ...event.data.object,
      metadata: { ...event.data.object.metadata, billing: 'PRO' },
    });
    await service.processWebhook(event);
    expect(subscription.createOrUpdateSubscription.mock.calls[0][5]).toBe(
      'PRO'
    );
  });

  it('replays an uncertain authorization with the original card after a replacement', async () => {
    stripe.paymentIntents.create.mockRejectedValueOnce(new Error('offline'));
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    stripe.paymentMethods.list.mockResolvedValue({
      data: [{ id: 'replacement', created: 4 }],
    });
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(stripe.paymentMethods.list).toHaveBeenCalledTimes(1);
    expect(stripe.paymentIntents.create.mock.calls[0]).toEqual(
      stripe.paymentIntents.create.mock.calls[1]
    );
    expect(stripe.paymentIntents.create.mock.calls[1][0].payment_method).toBe(
      'current'
    );
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledTimes(1);
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it('releases the original hold after another event uses up the trial', async () => {
    const update = {
      ...event,
      id: 'evt_update',
      type: 'customer.subscription.updated' as const,
    };
    const original = { id: 'pi_first', status: 'requires_capture' };
    stripe.paymentIntents.create
      .mockResolvedValueOnce({
        id: original.id,
        status: 'requires_confirmation',
      })
      .mockResolvedValueOnce({
        id: 'pi_second',
        status: 'requires_confirmation',
      });
    stripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('offline'));
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });

    stripe.paymentMethods.list.mockResolvedValue({
      data: [{ id: 'replacement', created: 4 }],
    });
    await expect(service.processWebhook(update)).resolves.toEqual({ ok: true });
    org.getOrgByCustomerId.mockResolvedValue({ allowTrial: false });
    stripe.paymentIntents.retrieve.mockResolvedValueOnce(original);
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(stripe.paymentIntents.cancel.mock.calls).toEqual([
      ['pi_first', { idempotencyKey: 'trial-card-release-evt_trial' }],
      ['pi_second', { idempotencyKey: 'trial-card-release-evt_update' }],
      ['pi_first', { idempotencyKey: 'trial-card-release-evt_trial' }],
    ]);
    expect(stripe.paymentIntents.retrieve).toHaveBeenCalledWith('pi_first');
    expect(stripe.paymentIntents.create).toHaveBeenCalledTimes(2);
    expect(stripe.paymentMethods.list).toHaveBeenCalledTimes(2);
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it('skips a new card check when the trial is no longer available', async () => {
    org.getOrgByCustomerId.mockResolvedValue({ allowTrial: false });
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(stripe.paymentMethods.list).not.toHaveBeenCalled();
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
  });

  it.each([
    { code: 'processing_error' },
    { code: 'card_declined', decline_code: 'issuer_not_available' },
  ])('does not cancel on a transient issuer response %j', async (details) => {
    stripe.paymentIntents.confirm.mockRejectedValueOnce({
      type: 'StripeCardError',
      ...details,
    });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it('checks a pending intent again and releases it once it becomes ready', async () => {
    const pending = { id: 'pi', status: 'processing' };
    stripe.paymentIntents.confirm.mockResolvedValue(pending);
    stripe.paymentIntents.retrieve
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({ ...pending, status: 'requires_capture' });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledTimes(1);
    expect(stripe.paymentIntents.create).toHaveBeenCalledTimes(1);
  });

  it('recognizes a successful release after a processing intent and lost response', async () => {
    const pending = { id: 'pi_pending', status: 'processing' };
    stripe.paymentIntents.create.mockResolvedValueOnce({
      id: pending.id,
      status: 'requires_confirmation',
    });
    stripe.paymentIntents.confirm.mockResolvedValue(pending);
    stripe.paymentIntents.retrieve
      .mockResolvedValueOnce({ ...pending, status: 'requires_capture' })
      .mockResolvedValueOnce({ ...pending, status: 'canceled' });
    stripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(subscription.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(stripe.paymentIntents.create).toHaveBeenCalledTimes(1);
    expect(stripe.paymentIntents.retrieve.mock.calls).toEqual([
      ['pi_pending'],
      ['pi_pending'],
    ]);
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledTimes(1);
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith('pi_pending', {
      idempotencyKey: 'trial-card-release-evt_trial',
    });
  });

  it('does not accept cancellation before a hold was ever approved', async () => {
    const pending = { id: 'pi', status: 'processing' };
    stripe.paymentIntents.confirm.mockResolvedValue(pending);
    stripe.paymentIntents.retrieve
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({ ...pending, status: 'canceled' });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      ok: false,
    });
    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it('never treats a failed status lookup as a terminal card rejection', async () => {
    stripe.paymentIntents.confirm.mockResolvedValue({
      id: 'pi',
      status: 'processing',
    });
    stripe.paymentIntents.retrieve.mockRejectedValueOnce({
      type: 'StripeCardError',
      code: 'expired_card',
    });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it('protects a subscription verified by another event from a late decline', async () => {
    stripe.paymentIntents.retrieve.mockResolvedValueOnce({
      id: 'pi',
      status: 'requires_confirmation',
    });
    stripe.paymentIntents.confirm
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce({ type: 'StripeCardError', code: 'expired_card' });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    org.getOrgByCustomerId.mockResolvedValue({ allowTrial: false });
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: false });
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it('keeps an explicit decline separate from transport failures', async () => {
    stripe.paymentIntents.confirm.mockRejectedValueOnce({
      type: 'StripeCardError',
      code: 'card_declined',
      decline_code: 'stolen_card',
    });
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: false });
    expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub');
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('current');
    expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
  });

  it.each([
    { code: 'card_declined', decline_code: 'generic_decline' },
    { code: 'card_declined', decline_code: 'insufficient_funds' },
    { code: 'card_declined', decline_code: 'do_not_honor' },
    { code: 'authentication_required' },
  ])(
    'cancels the trial on ordinary card rejection %j instead of retrying forever',
    async (details) => {
      stripe.paymentIntents.confirm.mockRejectedValueOnce({
        type: 'StripeCardError',
        ...details,
      });
      await expect(service.processWebhook(event)).resolves.toEqual({
        ok: false,
      });
      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub');
      expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('current');
      expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
    }
  );

  it.each(['requires_payment_method', 'requires_action'] as const)(
    'cancels the trial when a resumed intent is already in %s',
    async (status) => {
      stripe.paymentIntents.confirm.mockRejectedValueOnce(new Error('timeout'));
      await expect(service.processWebhook(event)).resolves.toMatchObject({
        retry: true,
      });
      stripe.paymentIntents.retrieve.mockResolvedValueOnce({
        id: 'pi',
        status,
        last_payment_error: {
          code: 'card_declined',
          decline_code: 'generic_decline',
        },
      });
      await expect(service.processWebhook(event)).resolves.toEqual({
        ok: false,
      });
      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub');
      expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('current');
      expect(subscription.createOrUpdateSubscription).not.toHaveBeenCalled();
    }
  );

  it('re-confirms a resumed intent after a transient issuer error and succeeds', async () => {
    stripe.paymentIntents.confirm
      .mockRejectedValueOnce({
        type: 'StripeCardError',
        code: 'processing_error',
      })
      .mockResolvedValueOnce({ id: 'pi', status: 'requires_capture' });
    await expect(service.processWebhook(event)).resolves.toMatchObject({
      retry: true,
    });
    stripe.paymentIntents.retrieve.mockResolvedValueOnce({
      id: 'pi',
      status: 'requires_payment_method',
      last_payment_error: { code: 'processing_error' },
    });
    await expect(service.processWebhook(event)).resolves.toEqual({ ok: true });
    expect(stripe.paymentIntents.confirm).toHaveBeenCalledTimes(2);
    expect(stripe.paymentIntents.confirm).toHaveBeenLastCalledWith('pi', {
      payment_method: 'current',
      off_session: true,
    });
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith('pi', {
      idempotencyKey: 'trial-card-release-evt_trial',
    });
    expect(subscription.createOrUpdateSubscription).toHaveBeenCalledTimes(1);
  });
});

describe('Chatbase refund retries', () => {
  const stripe = (Stripe as unknown as jest.Mock).mock.results[0].value;
  const subscription = {
    getSubscriptionByOrganizationId: jest
      .fn()
      .mockResolvedValue({ period: 'YEARLY' }),
    deleteSubscription: jest.fn(),
  };
  const service = new StripeService(
    subscription as any,
    { getOrgById: async () => ({ paymentId: 'cus_contract' }) } as any,
    null,
    null,
    null
  );
  const charge = {
    id: 'charge',
    status: 'succeeded',
    created: Math.floor(Date.now() / 1000),
    payment_intent: 'payment',
    amount: 12000,
    currency: 'usd',
  };
  const metadata = { reason: 'chatbase_refund', organizationId: 'org' };
  beforeEach(() => {
    jest.clearAllMocks();
    stripe.subscriptions.list.mockImplementation(async ({ status }) => ({
      data:
        status === 'all'
          ? [
              {
                id: 'sub',
                status: 'active',
                items: {
                  data: [{ price: { recurring: { interval: 'year' } } }],
                },
              },
              { id: 'expired', status: 'incomplete_expired' },
            ]
          : [],
    }));
    stripe.charges.list.mockResolvedValue({ data: [charge] });
    stripe.invoicePayments.list.mockResolvedValue({
      data: [{ invoice: 'invoice' }],
    });
    stripe.invoices.retrieve.mockResolvedValue({
      customer: 'cus_contract',
      parent: { subscription_details: { subscription: 'sub' } },
    });
  });

  it('resumes cancellation after a partial failure without a second refund', async () => {
    stripe.subscriptions.cancel.mockRejectedValueOnce(new Error('try again'));
    await expect(service.chatbaseRefund('org')).rejects.toThrow('try again');
    expect(stripe.refunds.create).toHaveBeenCalledWith(
      { charge: charge.id, amount: 1000, metadata },
      { idempotencyKey: 'chatbase-refund-org-charge-1000' }
    );
    stripe.charges.list.mockResolvedValue({
      data: [{ ...charge, amount_refunded: 1000 }],
    });
    stripe.refunds.list.mockResolvedValue({
      data: [{ id: 'refund', amount: 1000, metadata }],
    });
    await expect(service.chatbaseRefund('org')).resolves.toMatchObject({
      refunded: true,
      amount: 10,
      subscriptionCancelled: true,
    });
    expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
    expect(stripe.subscriptions.cancel.mock.calls).toEqual([['sub'], ['sub']]);
    expect(subscription.deleteSubscription).toHaveBeenCalledWith(
      'cus_contract',
      'stripe'
    );
  });

  it('does not cancel a subscription for an unrelated refund', async () => {
    stripe.charges.list.mockResolvedValue({
      data: [{ ...charge, amount_refunded: 1000 }],
    });
    stripe.refunds.list.mockResolvedValue({
      data: [
        {
          id: 'other',
          amount: 1000,
          metadata: { ...metadata, organizationId: 'other' },
        },
      ],
    });
    await expect(service.chatbaseRefund('org')).resolves.toMatchObject({
      refunded: false,
    });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('does not treat a one-off invoice as a subscription payment', async () => {
    stripe.invoices.retrieve.mockResolvedValue({
      customer: 'cus_contract',
      parent: null,
    });
    await expect(service.chatbaseRefund('org')).resolves.toMatchObject({
      refunded: false,
    });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it('rejects a repeat refund when an earlier charge was already refunded', async () => {
    stripe.charges.list.mockResolvedValue({
      data: [
        charge,
        {
          ...charge,
          id: 'earlier_charge',
          payment_intent: 'earlier_payment',
          refunded: true,
          amount_refunded: 1000,
        },
      ],
    });
    await expect(service.chatbaseRefund('org')).resolves.toMatchObject({
      refunded: false,
      reason: 'A refund was already issued for this customer',
    });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('rejects when lastCharge also has an additional non-chatbase partial refund', async () => {
    stripe.charges.list.mockResolvedValue({
      data: [{ ...charge, amount_refunded: 1500 }],
    });
    stripe.refunds.list.mockResolvedValue({
      data: [{ id: 'refund', amount: 1000, metadata }],
    });
    await expect(service.chatbaseRefund('org')).resolves.toMatchObject({
      refunded: false,
      reason: 'A refund was already issued for this customer',
    });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });
});
