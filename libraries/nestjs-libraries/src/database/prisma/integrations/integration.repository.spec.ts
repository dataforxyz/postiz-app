jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));

import { IntegrationRepository } from './integration.repository';

function fixture() {
  const integration = {
    findFirst: jest.fn().mockResolvedValue(null),
    findUnique: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    update: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    updateManyAndReturn: jest.fn(),
    upsert: jest.fn().mockResolvedValue({ id: 'channel-1' }),
  };
  const post = {
    groupBy: jest.fn().mockResolvedValue([]),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn(),
  };
  const customer = { findMany: jest.fn().mockResolvedValue([]) };
  const encryption = {
    hasProvider: jest.fn().mockReturnValue(false),
    encrypt: jest.fn(async (token: string) => token),
    encryptFields: jest.fn(async (row: unknown) => row),
    decrypt: jest.fn(async (token: string) => token),
    decryptFields: jest.fn(async (row: unknown) => row),
  };
  const repo = new IntegrationRepository(
    { model: { integration } } as any,
    { model: { post } } as any,
    {} as any,
    {} as any,
    { model: { customer } } as any,
    {} as any,
    encryption as any,
    {} as any
  );
  return { repo, integration, post, customer, encryption };
}

describe('IntegrationRepository channel scopes', () => {
  const allowed = ['channel-1', 'channel-2'];

  it('returns account deletion writes for remaining channels without reading credentials', async () => {
    const { repo, integration, post } = fixture();
    integration.findMany.mockResolvedValue([
      { id: 'old', internalId: 'already-deleted', deletedAt: new Date() },
      {
        id: 'active',
        internalId: 'page',
        rootInternalId: 'login',
        picture: 'picture',
        providerIdentifier: 'facebook',
        deletedAt: null,
      },
    ]);
    post.updateMany.mockReturnValue('posts write');
    integration.update.mockReturnValue('channel write');
    const deletion = await repo.deleteIntegrationsForAccount('org', true);
    expect(integration.findMany.mock.calls[0][0]).toEqual({
      where: { organizationId: 'org' },
      select: {
        id: true,
        internalId: true,
        rootInternalId: true,
        picture: true,
        providerIdentifier: true,
        deletedAt: true,
      },
    });
    expect(deletion).toEqual({
      writes: ['posts write', 'channel write'],
      channels: [
        {
          internalId: 'page',
          picture: 'picture',
          providerIdentifier: 'facebook',
        },
      ],
    });
    expect(integration.update).toHaveBeenCalledTimes(1);
    expect(integration.update).toHaveBeenCalledWith({
      where: { id: 'active' },
      data: expect.objectContaining({
        picture: null,
        profile: null,
        refreshToken: null,
        token: expect.stringMatching(/^deleted_/),
        customInstanceDetails: null,
        deletedAt: expect.any(Date),
      }),
      select: { id: true },
    });
  });

  it('intersects the requested channel with allowed IDs in reads and deletes', async () => {
    const { repo, integration, post } = fixture();
    const target = 'unlisted';
    const intersection = { equals: target, in: allowed };

    await repo.getIntegrationById('org', target, allowed);
    expect(integration.findFirst.mock.calls[0][0].where).toEqual({
      organizationId: 'org',
      id: intersection,
    });
    await repo.getIntegrationByInternalId('org', 'external-id', allowed);
    expect(integration.findFirst.mock.calls[1][0].where).toMatchObject({
      organizationId: 'org',
      internalId: 'external-id',
      id: { in: allowed },
      deletedAt: null,
    });
    await repo.getPostsForChannel('org', target, allowed);
    expect(post.groupBy.mock.calls[0][0].where).toMatchObject({
      organizationId: 'org',
      integrationId: intersection,
    });
    await repo.getPostingTimes('org', target, allowed);
    expect(integration.findMany.mock.calls[0][0].where).toMatchObject({
      organizationId: 'org',
      id: intersection,
    });
    await repo.deleteChannel('org', target, allowed);
    expect(integration.update.mock.calls[0][0].where).toEqual({
      organizationId: 'org',
      id: target,
      AND: { id: { in: allowed } },
    });
  });

  it('scopes customer membership, lists and health aggregations before reading rows', async () => {
    const { repo, integration, post, customer } = fixture();
    await repo.customers('org', allowed);
    expect(customer.findMany.mock.calls[0][0].where).toMatchObject({
      orgId: 'org',
      integrations: {
        some: { id: { in: allowed }, organizationId: 'org', deletedAt: null },
      },
    });
    await repo.getIntegrationsList('org', allowed);
    await repo.getInternalIntegrationsList('org', allowed);
    await repo.getIntegrationHealthList('org', allowed);
    await repo.getChannelHealth('org', false, allowed);
    expect(integration.findMany).toHaveBeenCalledTimes(4);
    for (const [query] of integration.findMany.mock.calls) {
      expect(query.where).toMatchObject({
        organizationId: 'org',
        deletedAt: null,
        id: { in: allowed },
      });
    }
    expect(integration.findMany.mock.calls[0][0].omit).toEqual({
      token: true,
      refreshToken: true,
    });
    expect(post.groupBy).toHaveBeenCalledTimes(2);
    for (const [query] of post.groupBy.mock.calls) {
      expect(query.where).toMatchObject({
        organizationId: 'org',
        deletedAt: null,
        integrationId: { in: allowed },
      });
    }
  });

  it('keeps the legacy empty scope and unscoped channel selection', async () => {
    const { repo, integration } = fixture();
    await repo.getIntegrationsList('org', []);
    await repo.getPostingTimes('org', 'channel-1');
    expect(integration.findMany.mock.calls[0][0].where).toEqual({
      deletedAt: null,
      organizationId: 'org',
    });
    expect(integration.findMany.mock.calls[1][0].where.id).toEqual('channel-1');
  });
});

describe('IntegrationRepository token transitions', () => {
  it('allows a legacy login with posts to confirm its current blog but never to switch those posts', async () => {
    const { repo, integration } = fixture();
    const login = {
      providerIdentifier: 'tumblr',
      internalId: 'primary',
      rootInternalId: 'primary',
      token: 'token',
      inBetweenSteps: true,
    };
    const selectBlog = async (internalId: string) => {
      integration.findFirst.mockResolvedValueOnce(login);
      return repo.updateIntegration(
        'row',
        {
          organizationId: 'org',
          internalId,
          inBetweenSteps: false,
          token: login.token,
        },
        login
      );
    };
    integration.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(selectBlog('secondary')).resolves.toBeNull();
    expect(integration.updateMany.mock.calls[0][0].where).toMatchObject({
      id: 'row',
      internalId: 'primary',
      posts: { none: {} },
    });
    await expect(selectBlog('primary')).resolves.toMatchObject({ id: 'row' });
    expect(integration.updateMany.mock.calls[1][0].where).not.toHaveProperty(
      'posts'
    );
  });

  it.each<[string[] | undefined, string | null]>([
    [['basic', 'messages'], '["basic","messages"]'],
    [[], '[]'],
    [undefined, null],
  ])(
    'replaces grants atomically with the connect token for %j',
    async (scopes, stored) => {
      const { repo, integration } = fixture();
      await repo.createOrUpdateIntegration(
        undefined,
        false,
        'org',
        'Login',
        undefined,
        'social',
        'login',
        'instagram',
        'new-token',
        'new-refresh',
        3600,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        scopes
      );
      const { create, update } = integration.upsert.mock.calls[0][0];
      for (const data of [create, update]) {
        expect(data).toMatchObject({
          token: 'new-token',
          inBetweenSteps: true,
          scopes: stored,
        });
      }
      expect(integration.updateMany).not.toHaveBeenCalled();
    }
  );

  it('renews a pending login in place without changing its state or updating siblings', async () => {
    const { repo, integration } = fixture();
    integration.findFirst.mockResolvedValue({ id: 'channel-1' });
    await repo.createOrUpdateIntegration(
      undefined,
      true,
      'org',
      'Login',
      undefined,
      'social',
      'login',
      'gmb',
      'rotated',
      'new-refresh',
      3600,
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      'login',
      { id: 'channel-1', token: 'old-access' }
    );
    expect(integration.updateMany).toHaveBeenCalledTimes(1);
    const { where, data } = integration.updateMany.mock.calls[0][0];
    expect(where).toMatchObject({
      id: 'channel-1',
      organizationId: 'org',
      token: 'old-access',
      rootInternalId: 'login',
      inBetweenSteps: true,
      disabled: false,
      deletedAt: null,
      refreshNeeded: false,
    });
    expect(data).toEqual({
      token: 'rotated',
      refreshToken: 'new-refresh',
      tokenExpiration: expect.any(Date),
    });
    expect(integration.upsert).not.toHaveBeenCalled();
  });

  it('restricts an OAuth reconnect to the original channel and fails closed after a replacement', async () => {
    const { repo, integration } = fixture();
    const reconnect = () =>
      repo.createOrUpdateIntegration(
        undefined,
        true,
        'org',
        'Page',
        undefined,
        'social',
        'page',
        'linkedin-page',
        'new-access',
        'new-refresh',
        3600,
        undefined,
        false,
        'page',
        undefined,
        undefined,
        'login',
        undefined,
        { id: 'channel-1', token: 'old-access' },
        ['pages']
      );
    integration.updateManyAndReturn
      .mockResolvedValueOnce([{ id: 'channel-1' }])
      .mockResolvedValueOnce([]);
    await expect(reconnect()).resolves.toEqual({ id: 'channel-1' });
    await expect(reconnect()).rejects.toMatchObject({ status: 400 });
    expect(integration.updateManyAndReturn.mock.calls[0][0].data).toMatchObject(
      {
        token: 'new-access',
        scopes: '["pages"]',
      }
    );
    expect(integration.updateManyAndReturn.mock.calls[0][0].where).toEqual({
      id: 'channel-1',
      organizationId: 'org',
      internalId: 'page',
      providerIdentifier: 'linkedin-page',
      deletedAt: null,
      token: 'old-access',
    });
    expect(integration.upsert).not.toHaveBeenCalled();
    expect(integration.updateMany).not.toHaveBeenCalled();
  });

  it('compares a decrypted snapshot but uses the stored ciphertext for the atomic write', async () => {
    const { repo, integration, encryption } = fixture();
    encryption.hasProvider.mockReturnValue(true);
    integration.findMany.mockResolvedValue([{ token: 'ciphertext' }]);
    encryption.decrypt.mockResolvedValue('current-token');
    await repo.disconnectChannel('org', 'channel-1', 'current-token');
    await repo.setBetweenRefreshSteps('channel-1', 'stale-token');
    expect(integration.updateMany.mock.calls[0][0].where.token).toEqual({
      in: ['ciphertext'],
    });
    expect(integration.updateMany.mock.calls[1][0].where.token).toEqual({
      in: [],
    });
    expect(encryption.encrypt).not.toHaveBeenCalled();
  });

  it('does not propagate a rotation that lost the conditional write to a reconnect', async () => {
    const { repo, integration } = fixture();
    integration.updateMany.mockResolvedValue({ count: 0 });
    const result = await repo.createOrUpdateIntegration(
      undefined,
      true,
      'org',
      'Page',
      undefined,
      'social',
      'page',
      'linkedin-page',
      'new-access',
      'new-refresh',
      3600,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      'login',
      { id: 'channel-1', token: 'old-access' }
    );
    expect(result).toBeNull();
    expect(integration.updateMany).toHaveBeenCalledTimes(1);
    expect(integration.updateMany.mock.calls[0][0].where).toEqual({
      id: 'channel-1',
      organizationId: 'org',
      internalId: 'page',
      providerIdentifier: 'linkedin-page',
      rootInternalId: 'login',
      token: 'old-access',
      deletedAt: null,
      disabled: false,
      refreshNeeded: false,
      inBetweenSteps: false,
    });
    expect(integration.upsert).not.toHaveBeenCalled();
    expect(integration.findFirst).not.toHaveBeenCalled();
  });

  it('only shares a rotation with active channels of the same login using the old token', async () => {
    const { repo, integration } = fixture();
    await repo.createOrUpdateIntegration(
      undefined,
      true,
      'org',
      'Page',
      undefined,
      'social',
      'page',
      'linkedin-page',
      'new-access',
      '',
      3600,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      'login',
      { id: 'channel-1', token: 'old-access' }
    );
    expect(integration.updateMany.mock.calls[1][0].where).toMatchObject({
      rootInternalId: 'login',
      providerIdentifier: { startsWith: 'linkedin' },
      token: 'old-access',
      disabled: false,
      deletedAt: null,
      inBetweenSteps: false,
      refreshNeeded: false,
    });
    for (const [query] of integration.updateMany.mock.calls) {
      expect(query.data.token).toEqual('new-access');
      expect(query.data).not.toHaveProperty('refreshToken');
      expect(query.data).not.toHaveProperty('scopes');
    }
  });

  it.each<[string, boolean, unknown]>([
    ['instagram', false, null],
    ['facebook', false, null],
    ['instagram', true, expect.any(Date)],
    ['instagram-standalone', false, expect.any(Date)],
  ])(
    'uses the right expiration for %s inBetweenSteps=%s',
    async (provider, between, expiry) => {
      const { repo, integration } = fixture();
      await repo.createOrUpdateIntegration(
        undefined,
        false,
        'org',
        'Page',
        undefined,
        'social',
        'page',
        provider,
        'access',
        'refresh',
        3600,
        undefined,
        between
      );
      const args = integration.upsert.mock.calls[0][0];
      expect(args.create.tokenExpiration).toEqual(expiry);
      expect(args.update.tokenExpiration).toEqual(expiry);
    }
  );
});
