jest.mock('@gitroom/backend/services/auth/auth.middleware', () => ({
  connectBrowser: jest.fn(),
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/posts/posts.service',
  () => ({ PostsService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/automations/automation.service',
  () => ({ AutomationService: class {} })
);
jest.mock(
  '@gitroom/backend/services/auth/permissions/permissions.service',
  () => ({ PermissionsService: class {} })
);

import { IntegrationsController } from './integrations.controller';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

describe('dashboard provider calls', () => {
  const provider = { pages: jest.fn() };
  const manager = {
    getSocialIntegration: () => provider,
    isDashboardCallable: jest.fn(),
  };
  const integrations = {
    getIntegrationById: jest.fn(),
    needsPageSelection: jest.fn(),
  };
  const refresh = { refresh: jest.fn(), refreshForPageSelection: jest.fn() };
  const controller = new IntegrationsController(
    manager as any,
    integrations as any,
    null,
    refresh as any,
    null,
    null
  );
  const pages = () =>
    controller.functionIntegration({ id: 'org' } as any, {
      id: 'login',
      name: 'pages',
      data: {},
    });

  beforeEach(() => {
    jest.resetAllMocks();
    manager.isDashboardCallable.mockReturnValue(true);
    integrations.getIntegrationById.mockResolvedValue({
      token: 'previous',
      refreshToken: 'previous-refresh',
      internalId: 'account',
      tokenExpiration: new Date(0),
    });
    integrations.needsPageSelection.mockReturnValue(true);
    refresh.refreshForPageSelection.mockResolvedValue({
      accessToken: 'fresh',
      refreshToken: 'rotated',
    });
    refresh.refresh.mockResolvedValue({ accessToken: 'fresh' });
  });

  it('renews an expired login before requesting pages and never renews it twice', async () => {
    provider.pages.mockRejectedValue(new RefreshToken('test', '{}', ''));
    await expect(pages()).resolves.toBe(false);
    expect(provider.pages).toHaveBeenCalledTimes(1);
    expect(provider.pages).toHaveBeenCalledWith(
      'fresh',
      {},
      'account',
      expect.objectContaining({ refreshToken: 'rotated' })
    );
    expect(refresh.refreshForPageSelection).toHaveBeenCalledTimes(1);
    expect(refresh.refresh).not.toHaveBeenCalled();
  });

  it('renews on rejection even when no expiry was recorded', async () => {
    integrations.getIntegrationById.mockResolvedValue({
      token: 'old',
      tokenExpiration: null,
    });
    provider.pages
      .mockRejectedValueOnce(new RefreshToken('test', '{}', ''))
      .mockResolvedValue(['page']);
    await expect(pages()).resolves.toEqual(['page']);
    expect(provider.pages.mock.calls.map(([token]) => token)).toEqual([
      'old',
      'fresh',
    ]);
    expect(refresh.refreshForPageSelection).toHaveBeenCalledTimes(1);
    expect(refresh.refresh).not.toHaveBeenCalled();
  });

  it('bounds retries for an active channel even when new credentials are repeatedly rejected', async () => {
    integrations.needsPageSelection.mockReturnValue(false);
    provider.pages.mockRejectedValue(new RefreshToken('test', '{}', ''));
    await expect(pages()).resolves.toBe(false);
    expect(provider.pages.mock.calls.map(([token]) => token)).toEqual([
      'previous',
      'fresh',
    ]);
    expect(refresh.refresh).toHaveBeenCalledTimes(1);
    expect(refresh.refreshForPageSelection).not.toHaveBeenCalled();
  });

  it('verifies the requested function before attempting any refresh', async () => {
    manager.isDashboardCallable.mockReturnValue(false);
    await expect(pages()).rejects.toThrow('Function not found');
    expect(refresh.refreshForPageSelection).not.toHaveBeenCalled();
    expect(provider.pages).not.toHaveBeenCalled();
  });
});
