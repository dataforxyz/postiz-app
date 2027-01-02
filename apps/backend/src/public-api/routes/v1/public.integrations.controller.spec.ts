import 'reflect-metadata';

jest.mock('@sentry/nestjs', () => ({
  metrics: {
    count: jest.fn(),
  },
}));

jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: {
    createStorage: jest.fn(() => ({
      uploadFile: jest.fn(),
    })),
  },
}));

jest.mock('@gitroom/nestjs-libraries/upload/custom.upload.validation', () => ({
  CustomFileValidationPipe: class {
    transform(value: unknown) {
      return value;
    }
  },
  getMaxSize: jest.fn(() => 1024),
}));

jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  socialIntegrationList: [],
  IntegrationManager: class {},
}));

jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));

jest.mock('@gitroom/helpers/utils/sanitize.post.content', () => ({
  sanitizePostContent: (value: unknown) => value,
}));

jest.mock('file-type', () => ({
  fileTypeFromBuffer: jest.fn(),
  fileTypeStream: jest.fn(),
}));

import { PublicIntegrationsController } from './public.integrations.controller';
import { socialIntegrationList } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { PostValidationException } from '@gitroom/backend/api/routes/posts.validation.exception';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { Reflector } from '@nestjs/core';
import { ScopeGuard } from '@gitroom/backend/services/auth/permissions/scope.guard';

describe('PublicIntegrationsController', () => {
  const integrationService = {
    getInternalIntegrationsList: jest.fn(),
    getIntegrationHealthList: jest.fn(),
    getIntegrationById: jest.fn(),
    pageNeverSelected: jest.fn().mockReturnValue(false),
    createConnectLink: jest.fn(),
  };
  const postsService = {
    mapTypeToPost: jest.fn(),
    validatePosts: jest.fn(),
    createPost: jest.fn(),
    changePostStatus: jest.fn(),
    getPostsPage: jest.fn(),
    updatePostSettings: jest.fn(),
    updatePostAttachments: jest.fn(),
    updatePostDate: jest.fn(),
    getInternalPostsByIds: jest.fn(),
    getInternalPostsByIntegrationWindow: jest.fn(),
    checkPostAnalytics: jest.fn(),
    getPostAnalyticsReport: jest.fn(),
  };
  const mediaService = { saveFile: jest.fn() };
  const notificationService = {};
  const integrationManager = {
    getMigrationTarget: jest.fn(),
    getAllTools: jest.fn(),
  };
  const refreshIntegrationService = { refresh: jest.fn() };

  let controller: PublicIntegrationsController;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS;
    controller = new PublicIntegrationsController(
      integrationService as any,
      postsService as any,
      mediaService as any,
      notificationService as any,
      integrationManager as any,
      refreshIntegrationService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
  });

  it('requires account selection before invoking a channel tool or refreshing its token', async () => {
    const lookup = jest.fn();
    socialIntegrationList.push({ identifier: 'pending', lookup } as any);
    try {
      integrationService.getIntegrationById.mockResolvedValueOnce({
        id: 'row',
        providerIdentifier: 'pending',
        inBetweenSteps: true,
      });
      integrationService.pageNeverSelected.mockReturnValueOnce(true);
      integrationManager.getAllTools.mockReturnValueOnce({
        pending: [{ methodName: 'lookup' }],
      });
      await expect(
        controller.triggerIntegrationTool(
          { id: 'org' } as any,
          'row',
          { methodName: 'lookup', data: {} },
          {
            tokenScopes: { permissions: ['read'], integrationIds: ['row'] },
          } as any
        )
      ).rejects.toMatchObject({ status: 400 });
      expect(lookup).not.toHaveBeenCalled();
      expect(refreshIntegrationService.refresh).not.toHaveBeenCalled();
    } finally {
      socialIntegrationList.pop();
    }
  });

  it('retries a provider tool once with rotated credentials and identifies channel failure', async () => {
    const attempted: string[][] = [];
    const lookup = jest.fn(async (token, _data, _id, row) => {
      attempted.push([token, row.refreshToken]);
      throw new RefreshToken('test', '{}', '', 'Expired');
    });
    socialIntegrationList.push({ identifier: 'test', lookup } as any);
    try {
      integrationService.getIntegrationById.mockResolvedValueOnce({
        id: 'row',
        providerIdentifier: 'test',
        internalId: 'account',
        token: 'old',
        refreshToken: 'refresh-old',
      });
      integrationManager.getAllTools.mockReturnValue({
        test: [{ methodName: 'lookup' }],
      });
      refreshIntegrationService.refresh.mockResolvedValueOnce({
        accessToken: 'new',
        refreshToken: 'refresh-new',
      });
      await expect(
        controller.triggerIntegrationTool(
          { id: 'org' } as any,
          'row',
          { methodName: 'lookup', data: {} },
          {
            tokenScopes: { permissions: ['read'], integrationIds: ['row'] },
          } as any
        )
      ).rejects.toMatchObject({
        status: 401,
        response: { error_class: 'platform_oauth', integration_id: 'row' },
      });
      expect(attempted).toEqual([
        ['old', 'refresh-old'],
        ['new', 'refresh-new'],
      ]);
      expect(refreshIntegrationService.refresh).toHaveBeenCalledTimes(1);
      expect(integrationService.getIntegrationById).toHaveBeenCalledWith(
        'org',
        'row',
        ['row']
      );
    } finally {
      socialIntegrationList.pop();
    }
  });

  it('stores a validated public social return URL by generated OAuth state', async () => {
    process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS = 'juston.example.test';
    const generateAuthUrl = jest.fn().mockResolvedValue({
      codeVerifier: 'code-verifier',
      state: 'postiz-oauth-state',
      url: 'https://provider.example/oauth',
    });
    (integrationManager as any).getAllowedSocialsIntegrations = jest.fn(() => [
      'instagram',
    ]);
    (integrationManager as any).getSocialIntegration = jest.fn(() => ({
      generateAuthUrl,
    }));
    (ioRedis as any).set = jest.fn().mockResolvedValue('OK');

    const result = await controller.getIntegrationUrl(
      'instagram',
      '',
      'https://juston.example.test/channels/connect/return?provider=instagram',
      'signed-juston-state',
      { id: 'org-1' } as any,
      {} as any
    );

    expect(result).toEqual({ url: 'https://provider.example/oauth' });
    expect((ioRedis as any).set).toHaveBeenCalledWith(
      'redirect:postiz-oauth-state',
      'https://juston.example.test/channels/connect/return?provider=instagram&state=signed-juston-state',
      'EX',
      3600
    );
    expect((ioRedis as any).set).toHaveBeenCalledWith(
      'organization:postiz-oauth-state',
      'org-1',
      'EX',
      3600
    );
    expect((ioRedis as any).set).toHaveBeenCalledWith(
      'login:postiz-oauth-state',
      'code-verifier',
      'EX',
      3600
    );
  });

  it('translates a public reconnect row id to the provider internal id', async () => {
    const generateAuthUrl = jest.fn().mockResolvedValue({
      codeVerifier: 'code-verifier',
      state: 'postiz-oauth-state',
      url: 'https://provider.example/oauth',
    });
    (integrationManager as any).getAllowedSocialsIntegrations = jest.fn(() => [
      'tiktok',
    ]);
    (integrationManager as any).getSocialIntegration = jest.fn(() => ({
      generateAuthUrl,
    }));
    integrationService.getIntegrationById.mockResolvedValue({
      id: 'postiz-row-id',
      internalId: 'provider-account-id',
      providerIdentifier: 'tiktok',
    });
    (ioRedis as any).set = jest.fn().mockResolvedValue('OK');

    const result = await controller.getIntegrationUrl(
      'tiktok',
      'postiz-row-id',
      '',
      '',
      { id: 'org-1' } as any,
      {
        tokenScopes: {
          permissions: ['write'],
          integrationIds: ['postiz-row-id'],
        },
      } as any
    );

    expect(result).toEqual({ url: 'https://provider.example/oauth' });
    expect(integrationService.getIntegrationById).toHaveBeenCalledWith(
      'org-1',
      'postiz-row-id',
      ['postiz-row-id']
    );
    expect((ioRedis as any).set).toHaveBeenCalledWith(
      'refresh:postiz-oauth-state',
      'provider-account-id',
      'EX',
      3600
    );
    expect(integrationManager.getMigrationTarget).not.toHaveBeenCalled();
    expect(ioRedis.set).toHaveBeenCalledWith(
      'refreshRow:postiz-oauth-state',
      'postiz-row-id',
      'EX',
      3660
    );
    expect((ioRedis as any).set).not.toHaveBeenCalledWith(
      'refresh:postiz-oauth-state',
      'postiz-row-id',
      'EX',
      3600
    );
  });

  it('rejects reconnecting a row through a different provider', async () => {
    (integrationManager as any).getAllowedSocialsIntegrations = jest.fn(() => [
      'tiktok',
    ]);
    (integrationManager as any).getSocialIntegration = jest.fn(() => ({
      generateAuthUrl: jest.fn(),
    }));
    integrationService.getIntegrationById.mockResolvedValue({
      id: 'postiz-row-id',
      internalId: 'provider-account-id',
      providerIdentifier: 'instagram',
    });

    await expect(
      controller.getIntegrationUrl(
        'tiktok',
        'postiz-row-id',
        '',
        '',
        { id: 'org-1' } as any,
        {} as any
      )
    ).rejects.toMatchObject({
      response: {
        msg: 'Integration provider does not match reconnect provider',
      },
      status: 400,
    });
  });

  it('rejects reconnecting an integration outside the API token scope', async () => {
    (integrationManager as any).getAllowedSocialsIntegrations = jest.fn(() => [
      'tiktok',
    ]);
    (integrationManager as any).getSocialIntegration = jest.fn(() => ({
      generateAuthUrl: jest.fn(),
    }));
    integrationService.getIntegrationById.mockResolvedValue(null);

    await expect(
      controller.getIntegrationUrl(
        'tiktok',
        'out-of-scope-row-id',
        '',
        '',
        { id: 'org-1' } as any,
        {
          tokenScopes: {
            permissions: ['write'],
            integrationIds: ['allowed-row-id'],
          },
        } as any
      )
    ).rejects.toMatchObject({
      response: { msg: 'Integration not found' },
      status: 404,
    });
    expect(integrationService.getIntegrationById).toHaveBeenCalledWith(
      'org-1',
      'out-of-scope-row-id',
      ['allowed-row-id']
    );
  });

  it('allows scoped write tokens to create a new media upload', async () => {
    const guard = new ScopeGuard(new Reflector());
    const context = {
      getHandler: () => controller.uploadSimple,
      getClass: () => PublicIntegrationsController,
      switchToHttp: () => ({
        getRequest: () => ({
          tokenScopes: {
            permissions: ['write'],
            integrationIds: ['integration-1'],
          },
        }),
      }),
    } as any;

    expect(guard.canActivate(context)).toBe(true);
    await controller.uploadSimple(
      { id: 'org-1' } as any,
      { filename: 'upload.png', path: '/tmp/upload.png' } as any
    );

    expect(mediaService.saveFile).toHaveBeenCalledWith(
      'org-1',
      'upload.png',
      '/tmp/upload.png'
    );
  });

  it('requires an org-wide write token to start a new connection', async () => {
    await expect(
      controller.getIntegrationUrl(
        'tiktok',
        '',
        '',
        '',
        { id: 'org-1' } as any,
        {
          tokenScopes: {
            permissions: ['write'],
            integrationIds: ['integration-1'],
          },
        } as any
      )
    ).rejects.toMatchObject({
      response: {
        msg: 'Integration-restricted tokens cannot create connections',
      },
      status: 403,
    });
  });

  it('rejects public social return URLs outside the allowlist', async () => {
    (integrationManager as any).getAllowedSocialsIntegrations = jest.fn(() => [
      'instagram',
    ]);
    (integrationManager as any).getSocialIntegration = jest.fn(() => ({
      generateAuthUrl: jest.fn(),
    }));

    await expect(
      controller.getIntegrationUrl(
        'instagram',
        '',
        'https://evil.example/channels/connect/return',
        'signed-juston-state',
        { id: 'org-1' } as any,
        {} as any
      )
    ).rejects.toMatchObject({
      response: { msg: 'return_url host not allowed' },
      status: 400,
    });
  });

  it('requires write permission for public post status changes', () => {
    expect(
      Reflect.getMetadata(
        'token_permission',
        PublicIntegrationsController.prototype.changePostStatus
      )
    ).toBe('write');
  });

  it('forwards token integration scope when changing post status', async () => {
    postsService.changePostStatus.mockResolvedValue({
      id: 'post-1',
      state: 'QUEUE',
    });

    await controller.changePostStatus(
      { id: 'org-1' } as any,
      'post-1',
      { status: 'schedule' },
      {
        tokenScopes: {
          permissions: ['write'],
          integrationIds: ['integration-1'],
        },
      } as any
    );

    expect(postsService.changePostStatus).toHaveBeenCalledWith(
      'org-1',
      'post-1',
      'schedule',
      ['integration-1']
    );
  });

  it('preserves post validation exceptions for the validation filter', async () => {
    postsService.mapTypeToPost.mockResolvedValue({
      type: 'schedule',
      posts: [
        {
          value: [{ image: [] }],
          integration: { id: 'integration-1' },
        },
      ],
    });
    postsService.validatePosts.mockResolvedValue([
      {
        identifier: 'x',
        name: 'X',
        emptyContent: true,
      },
    ]);

    await expect(
      controller.createPost({ id: 'org-1' } as any, { type: 'schedule' }, {
        tokenScopes: null,
      } as any)
    ).rejects.toBeInstanceOf(PostValidationException);
  });

  it('returns integration health without raw credentials', async () => {
    integrationService.getIntegrationHealthList.mockResolvedValue([
      {
        id: 'integration-1',
        name: 'TikTok',
        providerIdentifier: 'tiktok',
        token: 'access-token',
        refreshToken: 'refresh-token',
        internalId: 'user-1',
        profile: 'profile',
        picture: 'pic',
        disabled: false,
        refreshNeeded: false,
        inBetweenSteps: false,
        tokenExpiration: new Date('2030-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        customer: { id: 'group-1', name: 'Group' },
      },
      {
        id: 'integration-2',
        name: 'Expired YouTube',
        providerIdentifier: 'youtube',
        token: '',
        refreshToken: 'refresh-token',
        internalId: 'user-2',
        profile: 'profile-2',
        picture: 'pic-2',
        disabled: true,
        refreshNeeded: true,
        inBetweenSteps: false,
        tokenExpiration: null,
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
        customer: null,
      },
      {
        id: 'integration-3',
        name: 'Connecting Instagram',
        providerIdentifier: 'instagram',
        token: '',
        refreshToken: '',
        internalId: '',
        profile: null,
        picture: null,
        disabled: false,
        refreshNeeded: false,
        inBetweenSteps: true,
        tokenExpiration: null,
        updatedAt: new Date('2026-01-03T00:00:00.000Z'),
        customer: null,
      },
    ]);

    const result = await controller.listIntegrationHealth(
      { id: 'org-1' } as any,
      {
        tokenScopes: {
          permissions: ['read'],
          integrationIds: ['integration-1'],
        },
      } as any
    );

    expect(integrationService.getIntegrationHealthList).toHaveBeenCalledWith(
      'org-1',
      ['integration-1']
    );
    expect(result.integrations[0]).toMatchObject({
      id: 'integration-1',
      provider: 'tiktok',
      internalId: 'user-1',
      auth: {
        needs_reconnect: false,
      },
    });
    expect(result.integrations[1]).toMatchObject({
      id: 'integration-2',
      provider: 'youtube',
      disabled: true,
      auth: {
        needs_reconnect: true,
      },
    });
    expect(result.integrations[2]).toMatchObject({
      id: 'integration-3',
      provider: 'instagram',
      auth: {
        status: 'unknown',
      },
    });
    expect(result.integrations[0]).not.toHaveProperty('token');
    expect(result.integrations[0]).not.toHaveProperty('refreshToken');
  });

  it('exposes credential-free post status on the non-internal route', async () => {
    postsService.getInternalPostsByIds.mockResolvedValue([
      {
        id: 'post-1',
        state: 'PUBLISHED',
        integrationId: 'integration-1',
        error: '',
      },
    ]);

    const result = await controller.getPostsStatus(
      { id: 'org-1' } as any,
      'post-1',
      {
        tokenScopes: {
          permissions: ['read'],
          integrationIds: ['integration-1'],
        },
      } as any
    );

    expect(postsService.getInternalPostsByIds).toHaveBeenCalledWith(
      'org-1',
      ['post-1'],
      ['integration-1']
    );
    expect(result.posts).toEqual([
      {
        id: 'post-1',
        state: 'PUBLISHED',
        integrationId: 'integration-1',
        error: '',
      },
    ]);
  });

  it('exposes credential-free post history on the non-internal route', async () => {
    postsService.getInternalPostsByIntegrationWindow.mockResolvedValue([
      {
        id: 'post-1',
        state: 'PUBLISHED',
        integrationId: 'integration-1',
      },
    ]);

    const result = await controller.getPostsHistory(
      { id: 'org-1' } as any,
      'integration-1',
      '2026-01-01T00:00:00Z',
      '2026-01-31T00:00:00Z',
      '25',
      {
        tokenScopes: {
          permissions: ['read'],
          integrationIds: ['integration-1'],
        },
      } as any
    );

    expect(
      postsService.getInternalPostsByIntegrationWindow
    ).toHaveBeenCalledWith(
      'org-1',
      ['integration-1'],
      {
        startDate: '2026-01-01T00:00:00Z',
        endDate: '2026-01-31T00:00:00Z',
        states: ['PUBLISHED'],
        limit: 25,
      },
      ['integration-1']
    );
    expect(result.posts).toEqual([
      {
        id: 'post-1',
        state: 'PUBLISHED',
        integrationId: 'integration-1',
      },
    ]);
  });

  it('requires an explicit token permission on every public route', () => {
    for (const name of Object.getOwnPropertyNames(
      PublicIntegrationsController.prototype
    )) {
      const handler = Reflect.get(PublicIntegrationsController.prototype, name);
      if (name !== 'constructor' && Reflect.hasMetadata('path', handler)) {
        expect([
          name,
          Reflect.getMetadata('token_permission', handler),
        ]).toEqual([name, expect.stringMatching(/^(read|write)$/)]);
      }
    }
  });

  it.each([
    'getMedia',
    'getMediaStatus',
    'getMe',
    'listGroups',
    'createConnectLink',
    'getNotifications',
    'getChannelHealth',
    'getOrgActivity',
    'resetCredits',
    'listUsers',
    'getAccountOverview',
    'getPostTimeline',
    'generateVideo',
    'videoFunction',
    'startClipping',
    'getClippings',
    'getClipping',
  ])('requires organization-wide access for %s', (name) => {
    expect(
      Reflect.getMetadata('org_wide_token', Reflect.get(controller, name))
    ).toBe(true);
  });

  it('scopes pagination and all three post-edit operations by integration', async () => {
    const req = {
      tokenScopes: { permissions: ['read', 'write'], integrationIds: ['a'] },
    } as any;
    const org = { id: 'org' } as any;
    const query = { page: 2 } as any;
    const settings = { text: 'hello' };
    await controller.getPosts(org, query, req);
    expect(postsService.getPostsPage).toHaveBeenCalledWith(
      'org',
      query,
      100,
      undefined,
      ['a']
    );
    await controller.updatePostSettings(org, 'p', { settings } as any, req);
    expect(postsService.updatePostSettings).toHaveBeenCalledWith(
      'org',
      'p',
      settings,
      'API',
      ['a']
    );
    await controller.updatePostAttachments(org, 'p', { attachments: [] }, req);
    expect(postsService.updatePostAttachments).toHaveBeenCalledWith(
      'org',
      'p',
      [],
      'API',
      ['a']
    );
    await controller.updatePostDate(
      org,
      'p',
      { date: '2030-01-01', timezone: 'UTC' },
      req
    );
    expect(postsService.updatePostDate).toHaveBeenCalledWith(
      'org',
      'p',
      '2030-01-01',
      'UTC',
      ['a']
    );
    for (const method of [
      controller.updatePostSettings,
      controller.updatePostAttachments,
      controller.updatePostDate,
    ]) {
      expect(Reflect.getMetadata('token_permission', method)).toBe('write');
    }
  });

  it('requires both admin access and channel capacity to issue connect links', () => {
    expect(
      Reflect.getMetadata('check_policy', controller.createConnectLink)
    ).toEqual(
      expect.arrayContaining([
        ['create', 'admin'],
        ['create', 'channel'],
      ])
    );
    expect(
      Reflect.getMetadata('token_permission', controller.createConnectLink)
    ).toBe('write');
  });

  it('applies Juston redirect policy to upstream connect links', async () => {
    const org = { id: 'org' } as any;
    process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS = 'app.example';
    for (const redirectUrl of [
      'https://other.example/',
      'https://guest@app.example/',
      'javascript:alert(1)',
    ]) {
      await expect(
        controller.createConnectLink(org, {
          integration: 'x',
          redirectUrl,
        } as any)
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(integrationService.createConnectLink).not.toHaveBeenCalled();
    await controller.createConnectLink(org, {
      integration: 'x',
      redirectUrl: 'https://app.example/return',
      allowMultiple: true,
    });
    expect(integrationService.createConnectLink).toHaveBeenCalledWith(
      'org',
      'x',
      'https://app.example/return',
      true
    );
  });

  it('leaves clipping off unless explicitly enabled', () => {
    delete process.env.ENABLE_CLIPPING;
    const org = { id: 'org' } as any;
    const disabled = expect.objectContaining({
      status: 404,
      response: { msg: 'Clipping is disabled' },
    });
    expect(() => controller.getClippings(org, 1)).toThrow(disabled);
    expect(() => controller.getClipping(org, '1')).toThrow(disabled);
    expect(() => controller.startClipping(org, {} as any)).toThrow(disabled);
  });

  it('rejects soft-deleted channels on integration-settings', async () => {
    integrationService.getIntegrationById.mockResolvedValueOnce({
      id: 'deleted-int',
      providerIdentifier: 'x',
      deletedAt: new Date(),
    });
    await expect(
      controller.getIntegrationSettings(
        { id: 'org' } as any,
        'deleted-int',
        { headers: {} } as any
      )
    ).rejects.toMatchObject({
      status: 404,
      response: { msg: 'Integration not found' },
    });
  });

  it('preserves HttpException msg details in createPost errors', async () => {
    process.env.RESTRICT_UPLOAD_DOMAINS = 'uploads.example.com';
    postsService.mapTypeToPost.mockResolvedValueOnce({
      type: 'now',
      posts: [
        {
          integration: { id: 'int-1' },
          value: [{ image: [{ path: 'https://other.example/a.png' }] }],
        },
      ],
    });
    try {
      await expect(
        controller.createPost(
          { id: 'org' } as any,
          { type: 'now', posts: [] },
          { headers: {} } as any
        )
      ).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({
          msg: expect.stringContaining('uploads.example.com'),
        }),
      });
    } finally {
      delete process.env.RESTRICT_UPLOAD_DOMAINS;
    }
  });

  it('adds the analytics status only when includeStatus=true', async () => {
    const report = {
      analytics: [] as unknown[],
      status: 'unavailable',
      missingScopes: [] as string[],
    };
    postsService.checkPostAnalytics.mockResolvedValue({ missing: true });
    postsService.getPostAnalyticsReport.mockResolvedValue(report);
    const request = {
      tokenScopes: { permissions: ['read'], integrationIds: ['integration-1'] },
    };
    const get = (includeStatus?: string) =>
      controller.getPostAnalytics(
        { id: 'org-1' } as any,
        'post-1',
        '30',
        includeStatus as any,
        request as any
      );

    await expect(get()).resolves.toEqual({ missing: true });
    await expect(get('false')).resolves.toEqual({ missing: true });
    expect(postsService.getPostAnalyticsReport).not.toHaveBeenCalled();

    await expect(get('true')).resolves.toEqual(report);
    expect(postsService.getPostAnalyticsReport).toHaveBeenCalledWith(
      'org-1',
      'post-1',
      30,
      ['integration-1']
    );
  });
});
