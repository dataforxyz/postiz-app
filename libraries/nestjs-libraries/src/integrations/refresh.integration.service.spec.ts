jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: {
    createStorage: jest.fn(() => ({
      uploadSimple: jest.fn(),
      isStoredUrl: () => false,
    })),
  },
}));

jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));

jest.mock('@gitroom/helpers/utils/timer', () => ({ timer: jest.fn() }));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));

import { timer } from '@gitroom/helpers/utils/timer';
import { RefreshIntegrationService } from './refresh.integration.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { InstagramProvider } from '@gitroom/nestjs-libraries/integrations/social/instagram.provider';
import { FacebookProvider } from '@gitroom/nestjs-libraries/integrations/social/facebook.provider';
import { YoutubeProvider } from './social/youtube.provider';
import { TumblrProvider } from './social/tumblr.provider';

describe('Refresh notification deduplication and non-refreshable tokens', () => {
  const makeIntegration = (overrides: Record<string, any> = {}) =>
    ({
      id: 'int-1',
      organizationId: 'org-1',
      name: 'AI CDMX',
      providerIdentifier: 'instagram',
      type: 'social',
      token: 'page-token___user-token',
      refreshToken: 'user-token',
      internalId: '17841459203796488',
      rootInternalId: '17841459203796488',
      picture: null,
      refreshNeeded: false,
      disabled: false,
      deletedAt: null,
      inBetweenSteps: false,
      tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
      ...overrides,
    } as any);

  describe('IntegrationRepository atomic transition guards', () => {
    const encryption = {
      hasProvider: () => false,
      encryptFields: async (row: unknown) => row,
      decrypt: async (value: string) => value,
    };
    it('disconnectChannel returns true only when transitioning refreshNeeded false -> true on matching non-disabled/non-deleted row', async () => {
      const updateMany = jest
        .fn()
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      const repo = new IntegrationRepository(
        { model: { integration: { updateMany } } } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        encryption as any,
        {} as any
      );

      await expect(
        repo.disconnectChannel('org-1', 'int-1', 'tok-1')
      ).resolves.toBe(true);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'int-1',
          organizationId: 'org-1',
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
          token: 'tok-1',
        },
        data: {
          refreshNeeded: true,
        },
      });

      await expect(repo.disconnectChannel('org-1', 'int-1', '')).resolves.toBe(
        false
      );
      expect(updateMany).toHaveBeenLastCalledWith({
        where: {
          id: 'int-1',
          organizationId: 'org-1',
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
          token: '',
        },
        data: {
          refreshNeeded: true,
        },
      });
    });

    it('setBetweenRefreshSteps returns true only when transitioning inBetweenSteps false -> true on matching non-disabled/non-deleted row', async () => {
      const updateMany = jest
        .fn()
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      const repo = new IntegrationRepository(
        { model: { integration: { updateMany } } } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        encryption as any,
        {} as any
      );

      await expect(repo.setBetweenRefreshSteps('int-1', 'tok-1')).resolves.toBe(
        true
      );
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'int-1',
          inBetweenSteps: false,
          refreshNeeded: false,
          disabled: false,
          deletedAt: null,
          token: 'tok-1',
        },
        data: {
          inBetweenSteps: true,
        },
      });

      await expect(repo.setBetweenRefreshSteps('int-1', '')).resolves.toBe(
        false
      );
      expect(updateMany).toHaveBeenLastCalledWith({
        where: {
          id: 'int-1',
          inBetweenSteps: false,
          refreshNeeded: false,
          disabled: false,
          deletedAt: null,
          token: '',
        },
        data: {
          inBetweenSteps: true,
        },
      });
    });

    it('needsToBeRefreshed excludes disabled integrations', async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      const repo = new IntegrationRepository(
        { model: { integration: { findMany } } } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        encryption as any,
        {} as any
      );

      await repo.needsToBeRefreshed();

      expect(findMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
          refreshNeeded: false,
        }),
      });
    });

    it.each(['temp-row', 'multi-page-copy'])(
      're-selects an existing disabled page from %s without enabling it',
      async (sourceId) => {
        const integrationModel = {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce({
              internalId: 'login-id',
              providerIdentifier: 'instagram',
              rootInternalId: 'login-id',
              refreshToken: 'fresh-login-token',
              token: 'login-token',
              scopes: '["instagram_basic"]',
              tokenExpiration: new Date('2030-01-01'),
            })
            .mockResolvedValueOnce({
              id: 'existing-page-row',
              token: 'old-page-token',
              scopes: '["instagram_basic","instagram_manage_messages"]',
            }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        };
        const postModel = {
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        };
        const repo = new IntegrationRepository(
          { model: { integration: integrationModel } } as any,
          { model: { post: postModel } } as any,
          {} as any,
          {} as any,
          {} as any,
          {} as any,
          encryption as any,
          {
            model: {
              $transaction: (run: (tx: any) => Promise<any>) =>
                run({ integration: integrationModel, post: postModel }),
            },
          } as any
        );

        await repo.updateIntegration(
          sourceId,
          {
            organizationId: 'org-1',
            internalId: '17841459203796488',
            inBetweenSteps: false,
            token: 'new-page-token',
            tokenExpiration: null,
          },
          { providerIdentifier: 'instagram', internalId: 'login-id' }
        );

        expect(
          integrationModel.updateMany.mock.calls[0][0].where
        ).toMatchObject({
          id: sourceId,
          token: 'login-token',
          scopes: '["instagram_basic"]',
          posts: { none: {} },
        });
        expect(postModel.updateMany).not.toHaveBeenCalled();
        expect(integrationModel.updateMany).toHaveBeenLastCalledWith({
          where: expect.objectContaining({
            id: 'existing-page-row',
            providerIdentifier: 'instagram',
            token: 'old-page-token',
            scopes: '["instagram_basic","instagram_manage_messages"]',
          }),
          data: expect.objectContaining({
            deletedAt: null,
            refreshNeeded: false,
            tokenExpiration: null,
            refreshToken: 'fresh-login-token',
            rootInternalId: 'login-id',
            scopes: '["instagram_basic"]',
          }),
        });
        expect(
          integrationModel.updateMany.mock.calls[1][0].data
        ).not.toHaveProperty('disabled');
      }
    );
  });

  describe('RefreshIntegrationService + IntegrationService', () => {
    let integrationRepository: any;
    let integrationManager: any;
    let notificationService: any;
    let temporalService: any;
    let integrationService: IntegrationService;
    let refreshService: RefreshIntegrationService;

    beforeEach(() => {
      jest.clearAllMocks();
      integrationRepository = {
        disconnectChannel: jest.fn(),
        setBetweenRefreshSteps: jest.fn(),
        needsToBeRefreshed: jest.fn(),
        getIntegrationById: jest.fn().mockResolvedValue(makeIntegration()),
        getIntegrationByInternalId: jest.fn().mockResolvedValue(null),
        getChannelPicture: jest.fn().mockResolvedValue(null),
        updateIntegration: jest.fn().mockResolvedValue({ id: 'int-1' }),
        checkForDeletedOnceAndUpdate: jest.fn(),
        createOrUpdateIntegration: jest
          .fn()
          .mockResolvedValue(makeIntegration()),
      };
      integrationManager = {
        getSocialIntegration: jest.fn(),
      };
      notificationService = {
        inAppNotification: jest.fn().mockResolvedValue(undefined),
      };
      temporalService = {
        client: { getRawClient: jest.fn() },
      };

      integrationService = new IntegrationService(
        integrationRepository,
        {} as any,
        integrationManager,
        notificationService,
        undefined as any,
        temporalService,
        {} as any,
        { saveHiddenFile: jest.fn() } as any
      );
      refreshService = new RefreshIntegrationService(
        integrationManager,
        integrationService,
        temporalService
      );
      (integrationService as any)._refreshIntegrationService = refreshService;
    });

    it.each([true, false])(
      'renews the picker login only, preserving inBetweenSteps=%s',
      async (inBetweenSteps) => {
        const pending = makeIntegration({
          inBetweenSteps,
          providerIdentifier: 'gmb',
        });
        const provider = {
          pageRequiredToPost: true,
          oneTimeToken: true,
          reConnect: jest.fn(),
          refreshToken: jest.fn().mockResolvedValue({ accessToken: 'rotated' }),
        };
        integrationManager.getSocialIntegration.mockReturnValue(provider);
        if (inBetweenSteps) {
          await expect(refreshService.refresh(pending)).resolves.toBe(false);
          expect(provider.refreshToken).not.toHaveBeenCalled();
        }
        await expect(
          refreshService.refreshForPageSelection(pending)
        ).resolves.toMatchObject({
          accessToken: 'rotated',
          refreshToken: pending.refreshToken,
        });
        const args =
          integrationRepository.createOrUpdateIntegration.mock.calls[0];
        expect(args[1]).toBe(false);
        expect(args[12]).toBe(inBetweenSteps);
        expect(args.slice(17)).toEqual([
          pending.rootInternalId,
          { id: pending.id, token: pending.token },
          undefined,
        ]);
        expect(provider.reConnect).not.toHaveBeenCalled();
      }
    );

    it('keeps the Tumblr login separate while selecting, refreshing and reconnecting a blog', async () => {
      const provider = new TumblrProvider();
      jest.spyOn(provider, 'fetch').mockImplementation(async (url) =>
        Response.json(
          String(url).endsWith('/oauth2/token')
            ? {
                access_token: 'token',
                refresh_token: 'refresh',
                expires_in: 3600,
                scope: 'write offline_access',
              }
            : {
                response: {
                  user: {
                    name: 'primary',
                    blogs: [
                      { name: 'primary', primary: true },
                      { name: 'secondary' },
                    ],
                  },
                },
              }
        )
      );
      const auth = await provider.authenticate({
        code: 'code',
        codeVerifier: 'verifier',
      });
      expect(auth).toMatchObject({
        id: 'primary',
        pickerId: 'tumblr:login:primary',
      });
      expect(await provider.refreshToken(auth.refreshToken)).toMatchObject({
        id: 'primary',
      });
      for (const id of ['primary', 'secondary']) {
        await expect(
          provider.reConnect(auth.id, id, auth.accessToken)
        ).resolves.toMatchObject({ id });
      }
    });

    it.each([new YoutubeProvider(), new TumblrProvider()])(
      'keeps an unfinished $identifier picker visible and renewable only interactively',
      async (provider) => {
        const login = makeIntegration({
          providerIdentifier: provider.identifier,
          inBetweenSteps: true,
        });
        const refresh = jest.spyOn(provider, 'refreshToken').mockResolvedValue({
          accessToken: 'rotated',
          id: login.internalId,
          name: login.name,
          username: '',
        });
        const reconnect = jest.spyOn(provider, 'reConnect');
        integrationManager.getSocialIntegration.mockReturnValue(provider);
        expect(integrationService.needsPageSelection(login, provider)).toBe(
          true
        );
        expect(integrationService.pageNeverSelected(login, provider)).toBe(
          true
        );
        await expect(refreshService.refresh(login)).resolves.toBe(false);
        expect(refresh).not.toHaveBeenCalled();
        await expect(
          refreshService.refreshForPageSelection(login)
        ).resolves.toMatchObject({
          accessToken: 'rotated',
        });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(reconnect).not.toHaveBeenCalled();
        expect(
          integrationRepository.createOrUpdateIntegration.mock.calls[0][12]
        ).toBe(true);

        // The primary blog or a legacy account can use the login's own ID.
        for (const internalId of [login.internalId, 'selected-channel']) {
          const complete = { ...login, internalId, inBetweenSteps: false };
          expect(
            integrationService.needsPageSelection(complete, provider)
          ).toBe(false);
          expect(integrationService.pageNeverSelected(complete, provider)).toBe(
            false
          );
          await expect(
            refreshService.refreshForPageSelection(complete)
          ).resolves.toBe(false);
        }
        expect(refresh).toHaveBeenCalledTimes(1);
      }
    );

    it('distinguishes a stale picker flag from a Facebook login without a Page', () => {
      const provider = new FacebookProvider();
      const login = makeIntegration({
        providerIdentifier: 'facebook',
        inBetweenSteps: true,
      });
      expect(integrationService.pageNeverSelected(login, provider)).toBe(true);
      const selected = { ...login, internalId: 'page' };
      expect(integrationService.pageNeverSelected(selected, provider)).toBe(
        false
      );
      expect(integrationService.needsPageSelection(selected, provider)).toBe(
        true
      );
    });

    it('rejects an invalid picker refresh or a page selected during renewal', async () => {
      const login = makeIntegration({ inBetweenSteps: true });
      const refreshToken = jest.fn().mockResolvedValue({ accessToken: 'new' });
      integrationManager.getSocialIntegration.mockReturnValue({ refreshToken });
      await expect(refreshService.refreshForPageSelection(login)).resolves.toBe(
        false
      );
      expect(refreshToken).not.toHaveBeenCalled();
      integrationManager.getSocialIntegration.mockReturnValue({
        refreshToken,
        pageRequiredToPost: true,
      });
      integrationRepository.createOrUpdateIntegration.mockResolvedValue(null);
      integrationRepository.getIntegrationById.mockResolvedValue({
        ...login,
        inBetweenSteps: false,
        token: 'selected',
        tokenExpiration: null,
      });
      await expect(refreshService.refreshForPageSelection(login)).resolves.toBe(
        false
      );
      expect(integrationRepository.disconnectChannel).not.toHaveBeenCalled();
    });

    it('sends only one notification on failed refresh and zero on repeated or stale-token calls', async () => {
      const provider = {
        refreshToken: jest.fn().mockResolvedValue({ accessToken: '' }),
      };
      integrationManager.getSocialIntegration.mockReturnValue(provider);
      integrationRepository.disconnectChannel
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      const integration = makeIntegration();

      await expect(
        refreshService.refresh(integration, 'expired')
      ).resolves.toBe(false);
      expect(integrationRepository.disconnectChannel).toHaveBeenCalledTimes(1);
      expect(integrationRepository.disconnectChannel).toHaveBeenCalledWith(
        'org-1',
        'int-1',
        'page-token___user-token'
      );
      expect(notificationService.inAppNotification).toHaveBeenCalledTimes(1);
      expect(notificationService.inAppNotification).toHaveBeenCalledWith(
        'org-1',
        'Your instagram channel was disconnected',
        expect.stringContaining('Reason: expired. Please reconnect it:'),
        true,
        false,
        'info'
      );

      // Even if a caller passes a stale snapshot with refreshNeeded: false,
      // the atomic DB transition prevents a second email.
      await expect(
        refreshService.refresh(integration, 'expired')
      ).resolves.toBe(false);
      expect(notificationService.inAppNotification).toHaveBeenCalledTimes(1);

      // A redundant disconnectChannel call from a caller also sends no email.
      await integrationService.disconnectChannel('org-1', integration);
      expect(notificationService.inAppNotification).toHaveBeenCalledTimes(1);
    });

    it('short-circuits refresh without calling provider or notifying for unavailable integrations', async () => {
      const provider = { refreshToken: jest.fn() };
      integrationManager.getSocialIntegration.mockReturnValue(provider);

      for (const overrides of [
        { refreshNeeded: true },
        { disabled: true },
        { deletedAt: new Date() },
        { inBetweenSteps: true },
      ]) {
        await expect(
          refreshService.refresh(makeIntegration(overrides))
        ).resolves.toBe(false);
      }

      expect(provider.refreshToken).not.toHaveBeenCalled();
      expect(integrationRepository.disconnectChannel).not.toHaveBeenCalled();
      expect(notificationService.inAppNotification).not.toHaveBeenCalled();
    });

    it('waits for a concurrent rotation and returns its tokens without writing them back', async () => {
      const old = makeIntegration({ providerIdentifier: 'linkedin' });
      const rotated = {
        ...old,
        token: 'winner-access',
        refreshToken: 'winner-refresh',
        tokenExpiration: new Date(Date.now() + 3600000),
      };
      integrationManager.getSocialIntegration.mockReturnValue({
        refreshToken: jest.fn().mockRejectedValue(new Error('invalid_grant')),
      });
      integrationRepository.getIntegrationById
        .mockResolvedValueOnce(old)
        .mockResolvedValueOnce(rotated);

      await expect(refreshService.refresh(old)).resolves.toMatchObject({
        accessToken: 'winner-access',
        refreshToken: 'winner-refresh',
        expiresIn: expect.any(Number),
      });
      expect(timer).toHaveBeenCalledWith(1000);
      expect(
        integrationRepository.createOrUpdateIntegration
      ).not.toHaveBeenCalled();
      expect(integrationRepository.disconnectChannel).not.toHaveBeenCalled();
      expect(notificationService.inAppNotification).not.toHaveBeenCalled();
    });

    it('does not return stale credentials when a successful refresh loses a reconnect race', async () => {
      const old = makeIntegration({ providerIdentifier: 'youtube', token: '' });
      integrationManager.getSocialIntegration.mockReturnValue({
        refreshToken: jest.fn().mockResolvedValue({ accessToken: 'lost' }),
      });
      integrationRepository.createOrUpdateIntegration.mockResolvedValue(null);
      integrationRepository.getIntegrationById.mockResolvedValue({
        ...old,
        token: 'reconnected',
        tokenExpiration: new Date(Date.now() + 60000),
      });

      await expect(refreshService.refresh(old)).resolves.toMatchObject({
        accessToken: 'reconnected',
      });
      const args =
        integrationRepository.createOrUpdateIntegration.mock.calls[0];
      expect(args[9]).toBe(old.refreshToken);
      expect(args.slice(17)).toEqual([
        old.rootInternalId,
        { id: old.id, token: '' },
        undefined,
      ]);
      expect(notificationService.inAppNotification).not.toHaveBeenCalled();
    });

    it.each([
      { disabled: true },
      { deletedAt: new Date() },
      { inBetweenSteps: true },
      { refreshNeeded: true },
      { rootInternalId: 'different-login' },
      { providerIdentifier: 'another-provider' },
      { internalId: 'another-page' },
      { token: '' },
    ])(
      'stops when stored credentials are no longer usable (%p)',
      async (change) => {
        integrationManager.getSocialIntegration.mockReturnValue({
          refreshToken: jest.fn().mockResolvedValue({ accessToken: '' }),
        });
        integrationRepository.getIntegrationById.mockResolvedValue(
          makeIntegration({
            token: 'other-access',
            refreshToken: 'other-refresh',
            tokenExpiration: new Date(Date.now() + 60000),
            ...change,
          })
        );
        await expect(refreshService.refresh(makeIntegration())).resolves.toBe(
          false
        );
        expect(
          integrationRepository.createOrUpdateIntegration
        ).not.toHaveBeenCalled();
        expect(integrationRepository.disconnectChannel).not.toHaveBeenCalled();
        expect(notificationService.inAppNotification).not.toHaveBeenCalled();
      }
    );

    it('setBetweenSteps passes token guard and notifies only once per inBetweenSteps transition', async () => {
      integrationRepository.setBetweenRefreshSteps
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      const integration = makeIntegration();

      await refreshService.setBetweenSteps(integration, 'reauth');
      await refreshService.setBetweenSteps(integration, 'reauth');

      expect(integrationRepository.setBetweenRefreshSteps).toHaveBeenCalledWith(
        'int-1',
        'page-token___user-token'
      );
      expect(notificationService.inAppNotification).toHaveBeenCalledTimes(1);
    });

    it('refreshTokens skips unknown and non-refreshable providers and continues past failed refreshes', async () => {
      const unknownIntegration = makeIntegration({
        id: 'unk-1',
        providerIdentifier: 'deprecated-provider',
      });
      const igIntegration = makeIntegration({
        id: 'ig-1',
        providerIdentifier: 'instagram',
      });
      const liIntegration = makeIntegration({
        id: 'li-1',
        providerIdentifier: 'linkedin',
      });
      const ytIntegration = makeIntegration({
        id: 'yt-1',
        providerIdentifier: 'youtube',
      });

      integrationRepository.needsToBeRefreshed.mockResolvedValue([
        unknownIntegration,
        igIntegration,
        liIntegration,
        ytIntegration,
      ]);
      integrationRepository.disconnectChannel.mockResolvedValue(true);
      integrationRepository.getIntegrationById.mockResolvedValue(liIntegration);

      const igProvider = {
        supportsTokenRefresh: false,
        refreshToken: jest.fn(),
      };
      const liProvider = {
        refreshToken: jest.fn().mockRejectedValue(new Error('invalid_grant')),
      };
      const ytProvider = {
        oneTimeToken: false,
        refreshToken: jest.fn().mockResolvedValue({
          accessToken: 'yt-access',
          refreshToken: 'yt-refresh',
          expiresIn: 3600,
        }),
      };

      integrationManager.getSocialIntegration.mockImplementation(
        (id: string) => {
          if (id === 'deprecated-provider') return undefined;
          if (id === 'instagram') return igProvider;
          if (id === 'linkedin') return liProvider;
          return ytProvider;
        }
      );

      await integrationService.refreshTokens();

      expect(igProvider.refreshToken).not.toHaveBeenCalled();
      expect(integrationRepository.disconnectChannel).toHaveBeenCalledTimes(1);
      expect(integrationRepository.disconnectChannel).toHaveBeenCalledWith(
        'org-1',
        'li-1',
        'page-token___user-token'
      );
      expect(notificationService.inAppNotification).toHaveBeenCalledTimes(1);
      expect(
        integrationRepository.createOrUpdateIntegration
      ).toHaveBeenCalledTimes(1);
    });

    it('checkAnalytics skips unavailable integrations, avoids proactive refresh on page tokens, and bounds RefreshToken retry', async () => {
      const analytics = jest
        .fn()
        .mockResolvedValueOnce([
          { label: 'Views', percentageChange: 0, data: [] },
        ]);
      const igProvider = {
        supportsTokenRefresh: false,
        refreshToken: jest.fn(),
        analytics,
      };
      integrationManager.getSocialIntegration.mockReturnValue(igProvider);

      // Already refreshNeeded -> immediate [] with zero provider/refresh calls
      integrationRepository.getIntegrationById.mockResolvedValueOnce(
        makeIntegration({ refreshNeeded: true })
      );
      await expect(
        integrationService.checkAnalytics({ id: 'org-1' } as any, 'int-1', '7')
      ).resolves.toEqual([]);
      expect(analytics).not.toHaveBeenCalled();
      expect(igProvider.refreshToken).not.toHaveBeenCalled();

      // Active non-refreshable Instagram integration with expired user-token date ->
      // skips proactive refresh and fetches analytics directly
      integrationRepository.getIntegrationById.mockResolvedValueOnce(
        makeIntegration({ refreshNeeded: false })
      );
      await expect(
        integrationService.checkAnalytics({ id: 'org-1' } as any, 'int-1', '7')
      ).resolves.toEqual([{ label: 'Views', percentageChange: 0, data: [] }]);
      expect(igProvider.refreshToken).not.toHaveBeenCalled();
      expect(analytics).toHaveBeenCalledTimes(1);

      // When a refreshable provider succeeds refresh() but analytics STILL throws RefreshToken,
      // recursion stops after a single retry and preserves allowedIds.
      const ytAnalytics = jest
        .fn()
        .mockRejectedValue(
          new RefreshToken('youtube', '{}', { message: 'expired' } as any)
        );
      const ytProvider = {
        refreshToken: jest.fn().mockResolvedValue({
          accessToken: 'refreshed-access',
          refreshToken: 'refreshed-refresh',
          expiresIn: 3600,
        }),
        analytics: ytAnalytics,
      };
      integrationManager.getSocialIntegration.mockReturnValue(ytProvider);
      integrationRepository.getIntegrationById.mockResolvedValue(
        makeIntegration({
          id: 'yt-1',
          providerIdentifier: 'youtube',
          tokenExpiration: new Date('2030-01-01T00:00:00.000Z'),
        })
      );

      await expect(
        integrationService.checkAnalytics(
          { id: 'org-1' } as any,
          'yt-1',
          '30',
          false,
          ['yt-1']
        )
      ).resolves.toEqual([]);
      expect(ytProvider.refreshToken).toHaveBeenCalledTimes(1);
      expect(ytAnalytics).toHaveBeenCalledTimes(2);
      expect(integrationRepository.getIntegrationById).toHaveBeenLastCalledWith(
        'org-1',
        'yt-1',
        ['yt-1']
      );
    });

    it('checkAnalytics does not disconnect a newly reconnected token B when stale token A fails', async () => {
      // Non-refreshable Instagram: stale token A fails -> disconnects with original snapshot token A
      // without reloading token B, so DB token guard rejects disconnecting B.
      const igAnalytics = jest
        .fn()
        .mockRejectedValueOnce(
          new RefreshToken('instagram', '{}', { message: 'expired' } as any)
        );
      integrationManager.getSocialIntegration.mockReturnValue({
        supportsTokenRefresh: false,
        analytics: igAnalytics,
      });
      integrationRepository.getIntegrationById.mockResolvedValueOnce(
        makeIntegration({ id: 'ig-1', token: 'token-A' })
      );
      integrationRepository.disconnectChannel.mockResolvedValueOnce(false);

      await expect(
        integrationService.checkAnalytics({ id: 'org-1' } as any, 'ig-1', '7')
      ).resolves.toEqual([]);
      expect(integrationRepository.disconnectChannel).toHaveBeenCalledWith(
        'org-1',
        'ig-1',
        'token-A'
      );
      expect(notificationService.inAppNotification).not.toHaveBeenCalled();

      // Refreshable YouTube: token A fails, reload sees newly reconnected token B ->
      // skips refresh() and retries analytics directly with token B.
      const ytAnalytics = jest
        .fn()
        .mockRejectedValueOnce(
          new RefreshToken('youtube', '{}', { message: 'expired' } as any)
        )
        .mockResolvedValueOnce([
          { label: 'Views', percentageChange: 0, data: [] },
        ]);
      const ytRefresh = jest.fn();
      integrationManager.getSocialIntegration.mockReturnValue({
        refreshToken: ytRefresh,
        analytics: ytAnalytics,
      });
      integrationRepository.getIntegrationById
        .mockResolvedValueOnce(
          makeIntegration({
            id: 'yt-2',
            providerIdentifier: 'youtube',
            token: 'token-A',
            tokenExpiration: new Date('2030-01-01T00:00:00.000Z'),
          })
        )
        .mockResolvedValueOnce(
          makeIntegration({
            id: 'yt-2',
            providerIdentifier: 'youtube',
            token: 'token-B',
            // Even if token B has a past tokenExpiration, stale failure of token A
            // must retry B directly rather than triggering refresh/disconnect on B.
            tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
          })
        );

      await expect(
        integrationService.checkAnalytics({ id: 'org-1' } as any, 'yt-2', '7')
      ).resolves.toEqual([{ label: 'Views', percentageChange: 0, data: [] }]);
      expect(ytRefresh).not.toHaveBeenCalled();
      expect(ytAnalytics).toHaveBeenNthCalledWith(
        2,
        '17841459203796488',
        'token-B',
        7
      );
    });

    it('keeps upstream analytics comparisons and the allowed channel IDs with a cause argument', async () => {
      const analytics = jest
        .fn()
        .mockResolvedValueOnce([
          { label: 'Views', data: [{ total: '4' }, { total: '5' }] },
        ])
        .mockResolvedValueOnce([
          { label: 'Views', data: [{ total: '3' }, { total: '2' }] },
        ]);
      integrationManager.getSocialIntegration.mockReturnValue({
        noRefreshBeforeCall: true,
        analyticsPreviousPeriod: true,
        analyticsDays: () => [7],
        refreshToken: jest.fn(),
        analytics,
      });
      const result = await integrationService.checkAnalytics(
        { id: 'org-1' } as any,
        'int-1',
        'invalid',
        false,
        '',
        ['int-1']
      );
      expect(integrationRepository.getIntegrationById).toHaveBeenCalledWith(
        'org-1',
        'int-1',
        ['int-1']
      );
      expect(analytics).toHaveBeenNthCalledWith(
        2,
        '17841459203796488',
        'page-token___user-token',
        7,
        7
      );
      expect(result[0]).toMatchObject({ total: '9', previous: { total: '5' } });
      expect(
        integrationRepository.createOrUpdateIntegration
      ).not.toHaveBeenCalled();
    });

    it('rejects nested selections before looking up or saving any page', async () => {
      const invalid = { id: { nested: 'value' } };
      await expect(
        integrationService.saveProviderPage('org-1', 'int-1', invalid)
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        integrationService.saveProviderPages(
          'org-1',
          'int-1',
          [{ id: 'valid' }, { id: [invalid] }],
          jest.fn()
        )
      ).rejects.toMatchObject({ status: 400 });
      expect(integrationRepository.getIntegrationById).not.toHaveBeenCalled();
      expect(integrationRepository.updateIntegration).not.toHaveBeenCalled();
    });

    it('saveProviderPage clears refreshNeeded and tokenExpiration for non-refreshable page providers', async () => {
      const fetchPageInformation = jest.fn().mockResolvedValue({
        id: '17841459203796488',
        name: 'AI CDMX',
        picture: 'https://example.com/pic.jpg',
        access_token: 'page-token___user-token',
        username: 'cdmxai',
      });
      integrationRepository.getIntegrationById.mockResolvedValue(
        makeIntegration({ inBetweenSteps: true, refreshNeeded: true })
      );
      integrationManager.getSocialIntegration.mockReturnValue({
        supportsTokenRefresh: false,
        fetchPageInformation,
      });

      await integrationService.saveProviderPage('org-1', 'int-1', {
        id: '17841459203796488',
        pageId: '12345',
        repeatedQuery: ['one', 'two'],
      });

      expect(integrationRepository.updateIntegration).toHaveBeenCalledWith(
        'int-1',
        expect.objectContaining({
          inBetweenSteps: false,
          refreshNeeded: false,
          tokenExpiration: null,
        }),
        expect.objectContaining({ id: 'int-1', inBetweenSteps: true })
      );
    });

    it('saves granted pages once, reuses a connected slot and reports original failure indices', async () => {
      const login = makeIntegration({
        inBetweenSteps: true,
        internalId: 'login',
      });
      const fetchPageInformation = jest.fn(
        async (_token: string, data: { id: string }) => ({
          id: data.id,
          name: data.id,
          access_token: 'access-' + data.id,
        })
      );
      integrationManager.getSocialIntegration.mockReturnValue({
        multiAdd: true,
        pageRequiredToPost: true,
        supportsTokenRefresh: false,
        fetchPageInformation,
      });
      integrationRepository.getIntegrationById.mockResolvedValue(login);
      integrationRepository.getIntegrationByInternalId.mockImplementation(
        async (_org: string, id: string) =>
          id === 'existing'
            ? makeIntegration({ id: 'connected', disabled: true })
            : null
      );
      integrationRepository.copyInBetweenIntegration = jest
        .fn()
        .mockResolvedValue({
          id: 'copy',
          internalId: 'login-copy',
        });
      const canAddChannel = jest.fn().mockResolvedValue(false);
      const result = await integrationService.saveProviderPages(
        'org-1',
        'int-1',
        [
          { id: 'existing' },
          { id: 'blocked', disabledReason: 'not_granted' },
          { id: 'new' },
          { id: 'new' },
          { id: 'over-limit' },
        ],
        canAddChannel
      );

      expect(result.success).toBe(false);
      expect(result.failed.map(({ index }) => index)).toEqual([1, 4]);
      expect(canAddChannel).toHaveBeenCalledTimes(1);
      expect(fetchPageInformation).toHaveBeenCalledTimes(3);
      expect(
        integrationRepository.copyInBetweenIntegration
      ).toHaveBeenCalledTimes(1);
      expect(
        integrationRepository.updateIntegration.mock.calls.map(
          ([id, data]: [string, any]) => [
            id,
            data.internalId,
            data.tokenExpiration,
          ]
        )
      ).toEqual([
        ['copy', 'existing', null],
        ['int-1', 'new', null],
      ]);
    });

    it('does not save a page without a token or abandon the login on lookup failure', async () => {
      integrationManager.getSocialIntegration.mockReturnValue({
        multiAdd: true,
        pageRequiredToPost: true,
        fetchPageInformation: jest
          .fn()
          .mockResolvedValueOnce({ id: 'missing', access_token: '' })
          .mockRejectedValueOnce(new Error('private provider details')),
      });
      integrationRepository.getIntegrationById.mockResolvedValue(
        makeIntegration({ inBetweenSteps: true })
      );
      const canAddChannel = jest.fn();
      const result = await integrationService.saveProviderPages(
        'org-1',
        'int-1',
        [{ id: 'missing' }, { id: 'rejected' }],
        canAddChannel
      );
      expect(result.success).toBe(false);
      expect(result.failed).toHaveLength(2);
      expect(result.failed[1].error).toBe('Could not add page');
      expect(integrationRepository.updateIntegration).not.toHaveBeenCalled();
      expect(canAddChannel).not.toHaveBeenCalled();
    });

    it('suggests optional permissions without marking an active channel disconnected', () => {
      const integration = makeIntegration({ scopes: '["required"]' });
      integrationManager.getSocialIntegration.mockReturnValue({
        scopes: ['required'],
        features: [
          { key: 'comments', scopes: ['optional'], pages: ['automations'] },
        ],
      });
      expect(integrationService.reconnectSuggested(integration)).toBe(true);
      expect(
        integrationService.reconnectSuggested({
          ...integration,
          scopes: '["required","optional"]',
        })
      ).toBe(false);
      expect(integration.refreshNeeded).toBe(false);
      expect(integrationRepository.disconnectChannel).not.toHaveBeenCalled();
      expect(notificationService.inAppNotification).not.toHaveBeenCalled();
    });
  });

  describe('Meta Graph error classification through real fetch + handleErrors', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
      global.fetch = originalFetch;
    });

    const mockHttpJsonResponse = (status: number, body: Record<string, any>) =>
      ({
        status,
        text: async () => JSON.stringify(body),
        json: async () => body,
      } as any);

    it('does NOT treat missing Instagram object (code 100, subcode 33) as RefreshToken', async () => {
      const ig = new InstagramProvider();
      expect(ig.supportsTokenRefresh).toBe(false);

      global.fetch = jest.fn().mockResolvedValue(
        mockHttpJsonResponse(400, {
          error: {
            message:
              "Unsupported get request. Object with ID '18084563420420528' does not exist",
            type: 'GraphMethodException',
            code: 100,
            error_subcode: 33,
          },
        })
      ) as any;

      await expect(
        ig.postAnalytics('ig-id', 'page___user', '18084563420420528', 30)
      ).resolves.toEqual([]);
    });

    it('does NOT treat Facebook object ID containing 490 or 1404078 as RefreshToken, but DOES match structured error_subcode 1404078', async () => {
      const fb = new FacebookProvider();
      expect(fb.supportsTokenRefresh).toBe(false);

      global.fetch = jest.fn().mockResolvedValue(
        mockHttpJsonResponse(400, {
          error: {
            message:
              "Unsupported get request. Object with ID '1234901404078999' does not exist",
            type: 'GraphMethodException',
            code: 100,
            error_subcode: 33,
          },
        })
      ) as any;

      await expect(
        fb.postAnalytics('fb-id', 'page-token', '1234901404078999', 30)
      ).resolves.toEqual([]);

      global.fetch = jest.fn().mockResolvedValue(
        mockHttpJsonResponse(400, {
          error: {
            message: 'Page publishing authorization required',
            type: 'OAuthException',
            code: 200,
            error_subcode: 1404078,
          },
        })
      ) as any;

      await expect(
        fb.postAnalytics('fb-id', 'page-token', '12345', 30)
      ).rejects.toBeInstanceOf(RefreshToken);
    });

    it('propagates RefreshToken on genuine Meta OAuth code 190 (subcode 463) in postAnalytics and analytics', async () => {
      const ig = new InstagramProvider();
      const fb = new FacebookProvider();

      global.fetch = jest.fn().mockResolvedValue(
        mockHttpJsonResponse(400, {
          error: {
            message: 'Session has expired',
            type: 'OAuthException',
            code: 190,
            error_subcode: 463,
          },
        })
      ) as any;

      await expect(
        ig.postAnalytics('ig-id', 'page___user', 'media-1', 30)
      ).rejects.toBeInstanceOf(RefreshToken);
      await expect(
        ig.analytics('ig-id', 'page___user', 30)
      ).rejects.toBeInstanceOf(RefreshToken);
      await expect(
        fb.postAnalytics('fb-id', 'page-token', 'post-1', 30)
      ).rejects.toBeInstanceOf(RefreshToken);
      await expect(
        fb.analytics('fb-id', 'page-token', 30)
      ).rejects.toBeInstanceOf(RefreshToken);
    });
  });
});
