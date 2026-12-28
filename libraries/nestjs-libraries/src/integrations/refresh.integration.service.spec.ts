jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: {
    createStorage: jest.fn(() => ({
      uploadSimple: jest.fn(),
    })),
  },
}));

jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));

import { RefreshIntegrationService } from './refresh.integration.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { InstagramProvider } from '@gitroom/nestjs-libraries/integrations/social/instagram.provider';
import { FacebookProvider } from '@gitroom/nestjs-libraries/integrations/social/facebook.provider';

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
    }) as any;

  describe('IntegrationRepository atomic transition guards', () => {
    it('disconnectChannel returns true only when transitioning refreshNeeded false -> true on non-deleted row', async () => {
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
        {} as any
      );

      await expect(repo.disconnectChannel('org-1', 'int-1')).resolves.toBe(
        true
      );
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'int-1',
          organizationId: 'org-1',
          refreshNeeded: false,
          deletedAt: null,
        },
        data: {
          refreshNeeded: true,
        },
      });

      await expect(repo.disconnectChannel('org-1', 'int-1')).resolves.toBe(
        false
      );
    });

    it('setBetweenRefreshSteps returns true only when transitioning inBetweenSteps false -> true on non-deleted row', async () => {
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
        {} as any
      );

      await expect(repo.setBetweenRefreshSteps('int-1')).resolves.toBe(true);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'int-1',
          inBetweenSteps: false,
          deletedAt: null,
        },
        data: {
          inBetweenSteps: true,
        },
      });

      await expect(repo.setBetweenRefreshSteps('int-1')).resolves.toBe(false);
    });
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
        getIntegrationById: jest.fn(),
        updateIntegration: jest.fn(),
        checkForDeletedOnceAndUpdate: jest.fn(),
        createOrUpdateIntegration: jest.fn(),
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
        temporalService
      );
      refreshService = new RefreshIntegrationService(
        integrationManager,
        integrationService,
        temporalService
      );
      (integrationService as any)._refreshIntegrationService = refreshService;
    });

    it('sends only one notification on failed refresh and zero on repeated calls', async () => {
      const provider = {
        refreshToken: jest.fn().mockResolvedValue({ accessToken: '' }),
      };
      integrationManager.getSocialIntegration.mockReturnValue(provider);
      integrationRepository.disconnectChannel
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      const integration = makeIntegration();

      await expect(refreshService.refresh(integration, 'expired')).resolves.toBe(
        false
      );
      expect(integrationRepository.disconnectChannel).toHaveBeenCalledTimes(1);
      expect(notificationService.inAppNotification).toHaveBeenCalledTimes(1);
      expect(notificationService.inAppNotification).toHaveBeenCalledWith(
        'org-1',
        'Could not refresh your instagram channel expired',
        expect.stringContaining(
          'Could not refresh your instagram channel expired.'
        ),
        true,
        false,
        'info'
      );

      // Even if a caller passes a stale snapshot with refreshNeeded: false,
      // the atomic DB transition prevents a second email.
      await expect(refreshService.refresh(integration, 'expired')).resolves.toBe(
        false
      );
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

    it('setBetweenSteps notifies only once per inBetweenSteps transition', async () => {
      integrationRepository.setBetweenRefreshSteps
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      const integration = makeIntegration();

      await refreshService.setBetweenSteps(integration, 'reauth');
      await refreshService.setBetweenSteps(integration, 'reauth');

      expect(notificationService.inAppNotification).toHaveBeenCalledTimes(1);
    });

    it('refreshTokens skips non-refreshable providers and continues past failed refreshes', async () => {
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
        igIntegration,
        liIntegration,
        ytIntegration,
      ]);
      integrationRepository.disconnectChannel.mockResolvedValue(true);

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
        'li-1'
      );
      expect(notificationService.inAppNotification).toHaveBeenCalledTimes(1);
      expect(
        integrationRepository.createOrUpdateIntegration
      ).toHaveBeenCalledTimes(1);
    });

    it('checkAnalytics skips unavailable integrations and avoids proactive refresh for non-refreshable page tokens', async () => {
      const analytics = jest.fn().mockResolvedValue([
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
    });

    it('saveProviderPage clears tokenExpiration for non-refreshable page providers', async () => {
      const fetchPageInformation = jest.fn().mockResolvedValue({
        id: '17841459203796488',
        name: 'AI CDMX',
        picture: 'https://example.com/pic.jpg',
        access_token: 'page-token___user-token',
        username: 'cdmxai',
      });
      integrationRepository.getIntegrationById.mockResolvedValue(
        makeIntegration({ inBetweenSteps: true })
      );
      integrationManager.getSocialIntegration.mockReturnValue({
        supportsTokenRefresh: false,
        fetchPageInformation,
      });

      await integrationService.saveProviderPage('org-1', 'int-1', {
        id: '17841459203796488',
        pageId: '12345',
      });

      expect(integrationRepository.updateIntegration).toHaveBeenCalledWith(
        'int-1',
        expect.objectContaining({
          inBetweenSteps: false,
          tokenExpiration: null,
        })
      );
    });
  });

  describe('InstagramProvider and FacebookProvider page-token flags and RefreshToken propagation', () => {
    it('marks InstagramProvider and FacebookProvider as non-refreshable and rethrows RefreshToken in postAnalytics', async () => {
      const ig = new InstagramProvider();
      const fb = new FacebookProvider();

      expect(ig.supportsTokenRefresh).toBe(false);
      expect(fb.supportsTokenRefresh).toBe(false);

      const refreshErr = new RefreshToken(
        'instagram',
        '{}',
        { message: 'REVOKED_ACCESS_TOKEN' } as any
      );
      jest.spyOn(ig, 'fetch').mockRejectedValue(refreshErr);
      jest.spyOn(fb, 'fetch').mockRejectedValue(refreshErr);

      await expect(
        ig.postAnalytics('ig-id', 'page___user', 'media-1', 30)
      ).rejects.toBe(refreshErr);
      await expect(
        fb.postAnalytics('fb-id', 'page-token', 'post-1', 30)
      ).rejects.toBe(refreshErr);
    });
  });
});
