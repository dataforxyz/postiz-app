const redis = new Map<string, string>();

jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: jest.fn(async (key: string) => redis.get(key) ?? null),
    del: jest.fn(),
  },
}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);

import { NoAuthIntegrationsController } from './no.auth.integrations.controller';

describe('Reconnecting a channel that was chosen from a list of pages', () => {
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
      { createOrUpdateIntegration } as any,
      { startRefreshWorkflow: jest.fn().mockResolvedValue(false) } as any,
      { getOrgById: jest.fn().mockResolvedValue({ id: 'org-1' }) } as any
    );
    await controller.connectSocialMedia('youtube', {
      state: 'state',
      code: 'code',
      timezone: '0',
      ...body,
    });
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
    redis.set('organization:state', 'org-1');
    redis.set('refresh:state', 'page-1');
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
