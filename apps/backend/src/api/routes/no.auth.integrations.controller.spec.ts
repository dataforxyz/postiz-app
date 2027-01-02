jest.mock('@gitroom/backend/services/auth/auth.middleware', () => ({
  connectBrowser: jest.fn(),
}));
jest.mock(
  '@gitroom/backend/services/auth/permissions/permissions.service',
  () => ({ PermissionsService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/integrations/social.abstract', () => ({
  NotEnoughScopes: class {
    constructor(public message: string, public returnURL?: string) {}
  },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));

import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { NoAuthIntegrationsController } from './no.auth.integrations.controller';

describe('Social connection callbacks', () => {
  const returnURL = 'https://app.example/return?state=caller-state';
  const redis = new Map<string, string>();
  const row = {
    id: 'channel',
    internalId: 'account',
    providerIdentifier: 'test',
    inBetweenSteps: false,
    token: 'private',
    refreshToken: 'private',
    customInstanceDetails: 'private',
    otherCredential: 'private',
  };
  const provider = {
    name: 'Provider',
    isChromeExtension: false,
    authenticate: jest.fn(),
    customFields: false,
    isBetweenSteps: false,
  };
  const integrations = {
    getIntegrationById: jest.fn(),
    getIntegrationByInternalId: jest.fn(),
    createOrUpdateIntegration: jest.fn(),
    clearAnalyticsCache: jest.fn(),
    migrateIntegrationOnConnect: jest.fn(),
    migrateIntegration: jest.fn(),
    saveProviderPage: jest.fn(),
  };
  const controller = new NoAuthIntegrationsController(
    {
      getAllowedSocialsIntegrations: () => ['test'],
      getSocialIntegration: () => provider,
    } as any,
    integrations as any,
    { startRefreshWorkflow: async () => {} } as any,
    { getOrgById: async () => ({ id: 'org', name: 'Workspace' }) } as any,
    { check: async () => ({ can: () => true }) } as any
  );
  const complete = (confirmed = true) =>
    controller.connectSocialMedia(
      'test',
      { state: 'state', code: 'code', timezone: '0', confirmed },
      { cookies: {} } as any
    );

  beforeEach(() => {
    delete process.env.NOT_SECURED;
    jest.clearAllMocks();
    redis.clear();
    redis.set('login:state', 'verifier');
    redis.set('provider:state', 'test');
    redis.set('organization:state', 'org');
    redis.set('redirect:state', returnURL);
    redis.set('refresh:state', row.internalId);
    redis.set('refreshRow:state', row.id);
    (ioRedis.get as unknown as jest.Mock).mockImplementation(
      async (key: string) => redis.get(key)
    );
    (ioRedis.set as unknown as jest.Mock).mockImplementation(
      async (key: string, value: string) => redis.set(key, value)
    );
    (ioRedis.del as unknown as jest.Mock).mockImplementation(
      async (...keys: string[]) =>
        keys.filter((key) => redis.delete(key)).length
    );
    provider.customFields = false;
    provider.isChromeExtension = false;
    provider.isBetweenSteps = false;
    provider.authenticate.mockResolvedValue({
      id: row.internalId,
      accessToken: 'private',
      name: 'Test',
    });
    integrations.getIntegrationByInternalId.mockResolvedValue(row);
    integrations.createOrUpdateIntegration.mockResolvedValue(row);
    integrations.clearAnalyticsCache.mockResolvedValue(undefined);
  });

  describe('extension refresh', () => {
    const request = {
      jwt: 'fixture',
      cookies: Buffer.from('[]').toString('base64'),
    };
    beforeEach(() => {
      provider.isChromeExtension = true;
      jest.spyOn(AuthService, 'verifyJWT').mockReturnValue({
        integrationId: row.id,
        organizationId: 'org',
        internalId: row.internalId,
        provider: row.providerIdentifier,
      } as any);
      jest
        .spyOn(AuthService, 'fixedEncryption')
        .mockReturnValue('stored-cookies');
    });
    afterEach(() => jest.restoreAllMocks());

    it.each([
      { deletedAt: new Date() },
      { disabled: true },
      { inBetweenSteps: true },
      { refreshNeeded: true },
    ])('does not refresh an unavailable channel %j', async (flags) => {
      integrations.getIntegrationById.mockResolvedValueOnce({
        ...row,
        ...flags,
      });
      await expect(
        controller.extensionRefreshCookies(request)
      ).rejects.toMatchObject({ status: 404 });
      expect(provider.authenticate).not.toHaveBeenCalled();
      expect(integrations.createOrUpdateIntegration).not.toHaveBeenCalled();
    });

    it('conditions new cookies on the exact active row and reports a concurrent reconnect', async () => {
      integrations.getIntegrationById.mockResolvedValue({
        ...row,
        rootInternalId: 'root',
      });
      integrations.createOrUpdateIntegration.mockResolvedValueOnce(null);
      await expect(
        controller.extensionRefreshCookies(request)
      ).rejects.toMatchObject({ status: 409 });
      expect(
        integrations.createOrUpdateIntegration.mock.calls[0].slice(-4)
      ).toEqual([
        'stored-cookies',
        undefined,
        'root',
        { id: row.id, token: row.token },
      ]);
      await expect(
        controller.extensionRefreshCookies(request)
      ).resolves.toEqual({ success: true });
    });
  });

  it('does not consume the OAuth state when browser confirmation is pending', async () => {
    await expect(complete(false)).rejects.toMatchObject({ status: 428 });
    expect(ioRedis.del).not.toHaveBeenCalled();
    expect(provider.authenticate).not.toHaveBeenCalled();
    const result = await complete();
    expect(result).toMatchObject({
      id: row.id,
      internalId: row.internalId,
      returnURL,
    });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(
      integrations.createOrUpdateIntegration.mock.calls[0].slice(17)
    ).toEqual([undefined, { id: row.id, token: row.token }, undefined]);
    await expect(complete()).rejects.toMatchObject({ status: 400 });
    expect(integrations.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
  });

  it('saves a reconnect’s grants with the credentials before clearing callback state', async () => {
    provider.isBetweenSteps = true;
    provider.authenticate.mockResolvedValueOnce({
      id: row.internalId,
      accessToken: 'new-access',
      name: 'Test',
      scopes: ['basic'],
    });
    const result = await controller.connectSocialMedia(
      'test',
      {
        state: 'state',
        code: 'code',
        timezone: '0',
        confirmed: true,
        refresh: row.internalId,
      },
      { cookies: {} } as any
    );
    const args = integrations.createOrUpdateIntegration.mock.calls[0];
    expect(args[8]).toBe('new-access');
    expect(args.slice(12, 14)).toEqual([false, undefined]);
    expect(args.slice(18)).toEqual([
      { id: row.id, token: row.token },
      ['basic'],
    ]);
    expect(result).not.toHaveProperty('scopes');
    expect(redis.has('refreshRow:state')).toBe(false);
  });

  it('permits only one simultaneous callback for the same verifier', async () => {
    const results = await Promise.allSettled([complete(), complete()]);
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    expect(provider.authenticate).toHaveBeenCalledTimes(1);
    expect(integrations.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
  });

  it('uses a separate picker row without changing the primary blog or the reconnect target', async () => {
    const pickerId = 'test:login:account';
    provider.isBetweenSteps = true;
    provider.authenticate.mockResolvedValue({
      id: row.internalId,
      pickerId,
      accessToken: 'new-access',
      name: 'Test',
    });
    await complete();
    expect(integrations.createOrUpdateIntegration.mock.calls[0][6]).toBe(
      row.internalId
    );
    expect(integrations.createOrUpdateIntegration.mock.calls[0][12]).toBe(
      false
    );

    redis.set('login:state', 'new-verifier');
    integrations.getIntegrationByInternalId.mockResolvedValueOnce(null);
    integrations.createOrUpdateIntegration.mockResolvedValueOnce({
      ...row,
      id: 'pending',
      internalId: pickerId,
      inBetweenSteps: true,
    });
    await complete();
    expect(integrations.getIntegrationByInternalId).toHaveBeenLastCalledWith(
      'org',
      pickerId
    );
    const args = integrations.createOrUpdateIntegration.mock.calls[1];
    expect(args[6]).toBe(pickerId);
    expect(args[12]).toBe(true);
    expect(args[16]).toBe(row.internalId);
    expect(redis.get('pageSelection:state')).toBe('pending');

    redis.set('login:state', 'third-verifier');
    redis.set('redirect:state', returnURL);
    integrations.getIntegrationByInternalId.mockResolvedValueOnce({
      ...row,
      internalId: pickerId,
    });
    await expect(complete()).rejects.toMatchObject({ status: 406 });
    expect(integrations.createOrUpdateIntegration).toHaveBeenCalledTimes(2);
  });

  it('preserves the scoped reconnect target and redirect across credential retries', async () => {
    provider.customFields = true;
    provider.authenticate.mockResolvedValueOnce('Invalid credentials');
    await expect(complete()).rejects.toMatchObject({
      status: 406,
      response: { returnURL },
    });
    expect(redis.get('refreshRow:state')).toBe(row.id);
    expect(redis.get('refresh:state')).toBe(row.internalId);
    provider.authenticate.mockResolvedValueOnce({
      id: 'other-account',
      name: 'Other',
    });
    await expect(complete()).rejects.toMatchObject({
      status: 406,
      response: { returnURL },
    });
    expect(integrations.migrateIntegration).not.toHaveBeenCalled();
    expect(integrations.createOrUpdateIntegration).not.toHaveBeenCalled();
  });

  it('rejects a removed or replaced channel without falling back to a fresh connection', async () => {
    for (const target of [
      null,
      { ...row, id: 'replacement' },
      { ...row, providerIdentifier: 'other' },
    ]) {
      redis.set('login:state', 'verifier');
      integrations.getIntegrationByInternalId.mockResolvedValueOnce(target);
      await expect(complete()).rejects.toMatchObject({
        status: 406,
        response: { returnURL },
      });
    }
    expect(integrations.createOrUpdateIntegration).not.toHaveBeenCalled();
  });

  it('limits the public page picker to the channel awaiting selection', async () => {
    await expect(
      controller.saveProviderPage(row.id, { state: 'state' })
    ).rejects.toMatchObject({ status: 400 });
    redis.delete('refresh:state');
    redis.delete('refreshRow:state');
    provider.isBetweenSteps = true;
    integrations.createOrUpdateIntegration.mockResolvedValue({
      ...row,
      inBetweenSteps: true,
    });
    await complete();
    await expect(
      controller.saveProviderPage('another', { state: 'state' })
    ).rejects.toMatchObject({ status: 400 });
    await controller.saveProviderPage(row.id, { state: 'state' });
    expect(integrations.saveProviderPage).toHaveBeenCalledWith('org', row.id, {
      state: 'state',
    });
  });
});

describe('Reconnecting a channel that was chosen from a list of pages', () => {
  const redis = new Map<string, string>();
  const login = {
    id: 'user-1',
    name: 'User',
    username: 'user',
    accessToken: 'user-access',
    refreshToken: 'new-refresh',
    expiresIn: 3599,
  };
  const page = {
    id: 'page-1',
    name: 'Page',
    username: 'page',
    accessToken: 'page-access',
    picture: 'https://example.com/page.png',
  };
  const provider = {
    isBetweenSteps: true,
    oneTimeToken: false,
    authenticate: jest.fn(),
    reConnect: jest.fn(),
  };
  const createOrUpdateIntegration = jest.fn();

  const connect = async (body = {}) => {
    const controller = new NoAuthIntegrationsController(
      {
        getAllowedSocialsIntegrations: () => ['youtube'],
        getSocialIntegration: () => provider,
      } as any,
      {
        createOrUpdateIntegration,
        getIntegrationByInternalId: jest.fn().mockResolvedValue({
          id: 'int-1',
          internalId: 'page-1',
          providerIdentifier: 'youtube',
          token: 'old-access',
        }),
        clearAnalyticsCache: jest.fn().mockResolvedValue(undefined),
      } as any,
      { startRefreshWorkflow: jest.fn().mockResolvedValue(false) } as any,
      { getOrgById: jest.fn().mockResolvedValue({ id: 'org-1' }) } as any,
      { check: jest.fn().mockResolvedValue({ can: () => true }) } as any
    );
    await controller.connectSocialMedia(
      'youtube',
      {
        state: 'state',
        code: 'code',
        timezone: '0',
        confirmed: true,
        ...body,
      },
      { cookies: {} } as any
    );
    const [, , , name, , , internalId, , token, refreshToken, expiresIn] =
      createOrUpdateIntegration.mock.lastCall;
    const login = createOrUpdateIntegration.mock.lastCall[16];
    return { name, internalId, token, refreshToken, expiresIn, login };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    createOrUpdateIntegration.mockResolvedValue({ id: 'int-1' });
    provider.authenticate.mockResolvedValue(login);
    provider.reConnect.mockResolvedValue(page);
    redis.clear();
    redis.set('login:state', 'verifier');
    redis.set('provider:state', 'youtube');
    redis.set('organization:state', 'org-1');
    redis.set('refresh:state', 'page-1');
    (ioRedis.get as unknown as jest.Mock).mockImplementation(
      async (key: string) => redis.get(key) ?? null
    );
    (ioRedis.set as unknown as jest.Mock).mockImplementation(
      async (key: string, value: string) => redis.set(key, value)
    );
    (ioRedis.del as unknown as jest.Mock).mockImplementation(
      async (...keys: string[]) =>
        keys.filter((key) => redis.delete(key)).length
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([{}, { refresh: '' }, { refresh: 'page-1' }])(
    'saves the page with the refresh token and expiry of the new login (%j)',
    async (body) => {
      await expect(connect(body)).resolves.toEqual({
        name: 'Page',
        internalId: 'page-1',
        token: 'page-access',
        refreshToken: 'new-refresh',
        expiresIn: 3599,
        login: 'user-1',
      });
      expect(provider.reConnect).toHaveBeenCalledWith(
        'user-1',
        'page-1',
        'user-access'
      );
    }
  );

  it('refuses a login the platform did not identify', async () => {
    provider.authenticate.mockResolvedValue({ ...login, id: undefined });
    await expect(connect()).rejects.toMatchObject({
      message: 'Authentication failed',
    });
    expect(provider.reConnect).not.toHaveBeenCalled();
    expect(createOrUpdateIntegration).not.toHaveBeenCalled();
  });

  it('does not invent a refresh token when the platform sends none', async () => {
    provider.authenticate.mockResolvedValue({
      ...login,
      refreshToken: undefined,
    });
    await expect(connect({ refresh: 'page-1' })).resolves.toMatchObject({
      refreshToken: undefined,
      expiresIn: 3599,
    });
  });
});
