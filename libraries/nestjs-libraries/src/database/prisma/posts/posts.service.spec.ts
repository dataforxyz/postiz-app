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

jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));

jest.mock('@gitroom/helpers/utils/sanitize.post.content', () => ({
  sanitizePostContent: (value: unknown) => value,
}));

import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  PostAnalyticsError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { PostsService } from './posts.service';

describe('PostsService', () => {
  const postRepository = {
    getPostById: jest.fn(),
    changeState: jest.fn(),
    changeDate: jest.fn(),
    createOrUpdatePost: jest.fn(),
  };
  const integrationManager = {
    getSocialIntegration: jest.fn(),
  };
  const integrationService = {
    disconnectChannel: jest.fn(),
  };
  const mediaService = {};
  const shortLinkService = {};
  const openaiService = {};
  const rawWorkflowList = jest.fn();
  const rawWorkflowStart = jest.fn();
  const getWorkflowHandle = jest.fn();
  const temporalService = {
    client: {
      getRawClient: jest.fn(() => ({
        workflow: {
          list: rawWorkflowList,
          start: rawWorkflowStart,
        },
      })),
      getWorkflowHandle,
    },
  };
  const refreshIntegrationService = {
    refresh: jest.fn(),
    refreshForAnalytics: jest.fn(),
  };

  let service: PostsService;

  beforeEach(() => {
    jest.clearAllMocks();
    rawWorkflowList.mockReturnValue((async function* () {})());
    rawWorkflowStart.mockResolvedValue(undefined);
    temporalService.client.getRawClient.mockReturnValue({
      workflow: {
        list: rawWorkflowList,
        start: rawWorkflowStart,
      },
    });
    service = new PostsService(
      postRepository as any,
      integrationManager as any,
      integrationService as any,
      mediaService as any,
      shortLinkService as any,
      openaiService as any,
      temporalService as any,
      refreshIntegrationService as any
    );
  });

  it('changes status for posts inside the allowed integration scope', async () => {
    jest.spyOn(service, 'startWorkflow').mockResolvedValue(undefined as any);
    postRepository.getPostById.mockResolvedValue({
      id: 'post-1',
      integrationId: 'integration-1',
      integration: {
        providerIdentifier: 'x',
      },
    });

    await expect(
      service.changePostStatus('org-1', 'post-1', 'schedule', [
        'integration-1',
      ])
    ).resolves.toEqual({ id: 'post-1', state: 'QUEUE' });

    expect(postRepository.changeState).toHaveBeenCalledWith('post-1', 'QUEUE');
  });

  it('rejects status changes outside the allowed integration scope', async () => {
    jest.spyOn(service, 'startWorkflow').mockResolvedValue(undefined as any);
    postRepository.getPostById.mockResolvedValue({
      id: 'post-1',
      integrationId: 'integration-2',
      integration: {
        providerIdentifier: 'x',
      },
    });

    await expect(
      service.changePostStatus('org-1', 'post-1', 'schedule', [
        'integration-1',
      ])
    ).rejects.toThrow(BadRequestException);

    expect(postRepository.changeState).not.toHaveBeenCalled();
  });

  it('logs and throws ServiceUnavailableException when Temporal workflow.start fails', async () => {
    const loggerError = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    rawWorkflowStart.mockRejectedValueOnce(new Error('temporal unavailable'));

    await expect(
      service.startWorkflow('tiktok', 'post-42', 'org-1', 'QUEUE')
    ).rejects.toThrow(ServiceUnavailableException);

    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining('post-42'),
      expect.anything()
    );
  });

  it('throws ServiceUnavailableException when Temporal raw client is missing for non-DRAFT posts', async () => {
    const loggerError = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    temporalService.client.getRawClient.mockReturnValue(undefined as any);

    await expect(
      service.startWorkflow('tiktok', 'post-43', 'org-1', 'QUEUE')
    ).rejects.toThrow(ServiceUnavailableException);

    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining('post-43')
    );
  });

  it('does not start a workflow for DRAFT posts', async () => {
    await expect(
      service.startWorkflow('tiktok', 'post-44', 'org-1', 'DRAFT')
    ).resolves.toBeUndefined();

    expect(rawWorkflowStart).not.toHaveBeenCalled();
  });

  it('propagates startWorkflow errors from createPost and marks orphaned QUEUE post ERROR', async () => {
    jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    integrationManager.getSocialIntegration.mockReturnValue({});
    postRepository.createOrUpdatePost.mockResolvedValue({
      posts: [{ id: 'post-99', state: 'QUEUE' }],
    });
    rawWorkflowStart.mockRejectedValueOnce(new Error('temporal down'));

    await expect(
      service.createPost('org-1', {
        type: 'schedule',
        date: '2026-12-29T12:00:00Z',
        shortLink: false,
        tags: [],
        posts: [
          {
            integration: { id: 'int-1' },
            settings: { __type: 'tiktok' },
            value: [{ content: 'hello', image: [] }],
          },
        ],
      } as any)
    ).rejects.toThrow(ServiceUnavailableException);

    expect(postRepository.changeState).toHaveBeenCalledWith(
      'post-99',
      'ERROR',
      expect.stringContaining('temporal down')
    );
  });

  it('propagates startWorkflow errors from changePostStatus and changeDate and reverts prior state', async () => {
    jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    postRepository.getPostById
      .mockResolvedValueOnce({
        id: 'post-1',
        state: 'DRAFT',
        integrationId: 'integration-1',
        integration: { providerIdentifier: 'tiktok' },
      })
      .mockResolvedValueOnce({
        id: 'post-1',
        state: 'ERROR',
        integrationId: 'integration-1',
        integration: { providerIdentifier: 'tiktok' },
      });
    postRepository.changeDate.mockResolvedValue({ id: 'post-1' });
    rawWorkflowStart.mockRejectedValue(new Error('temporal down'));

    await expect(
      service.changePostStatus('org-1', 'post-1', 'schedule')
    ).rejects.toThrow(ServiceUnavailableException);
    expect(postRepository.changeState).toHaveBeenNthCalledWith(
      1,
      'post-1',
      'QUEUE'
    );
    expect(postRepository.changeState).toHaveBeenNthCalledWith(
      2,
      'post-1',
      'DRAFT'
    );

    await expect(
      service.changeDate('org-1', 'post-1', '2026-12-29T12:00:00Z', 'schedule')
    ).rejects.toThrow(ServiceUnavailableException);
    expect(postRepository.changeState).toHaveBeenNthCalledWith(
      3,
      'post-1',
      'ERROR'
    );
  });

  it('checkPostAnalytics skips refresh and provider calls when integration is missing or unavailable', async () => {
    const postAnalytics = jest.fn();
    integrationManager.getSocialIntegration.mockReturnValue({
      postAnalytics,
    });

    postRepository.getPostById.mockResolvedValueOnce({
      id: 'post-missing-int',
      releaseId: '18084563420420528',
      integrationId: 'int-1',
      integration: null,
    });
    await expect(
      service.checkPostAnalytics('org-1', 'post-missing-int', 30)
    ).resolves.toEqual([]);

    for (const overrides of [
      { refreshNeeded: true },
      { disabled: true },
      { deletedAt: new Date() },
      { inBetweenSteps: true },
    ]) {
      postRepository.getPostById.mockResolvedValueOnce({
        id: 'post-1',
        releaseId: '18084563420420528',
        integrationId: 'int-1',
        integration: {
          id: 'int-1',
          providerIdentifier: 'instagram',
          token: 'page-token',
          tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
          refreshNeeded: false,
          disabled: false,
          deletedAt: null,
          inBetweenSteps: false,
          ...overrides,
        },
      });

      await expect(
        service.checkPostAnalytics('org-1', 'post-1', 30)
      ).resolves.toEqual([]);
    }

    expect(integrationManager.getSocialIntegration).not.toHaveBeenCalled();
    expect(
      refreshIntegrationService.refreshForAnalytics
    ).not.toHaveBeenCalled();
    expect(postAnalytics).not.toHaveBeenCalled();
  });

  it('checkPostAnalytics skips proactive refresh for non-refreshable page tokens and bounds RefreshToken retry', async () => {
    const insights = [
      {
        label: 'Views',
        percentageChange: 0,
        data: [{ total: '172', date: '2026-12-28' }],
      },
    ];
    const postAnalytics = jest.fn().mockResolvedValueOnce(insights);
    integrationManager.getSocialIntegration.mockReturnValue({
      supportsTokenRefresh: false,
      postAnalytics,
    });

    const postRecord = {
      id: 'post-1',
      releaseId: '18084563420420528',
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        providerIdentifier: 'instagram',
        internalId: '17841459203796488',
        token: 'page-token',
        tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
        refreshNeeded: false,
        disabled: false,
        deletedAt: null,
        inBetweenSteps: false,
      },
    };
    postRepository.getPostById.mockResolvedValue(postRecord);

    await expect(
      service.checkPostAnalytics('org-1', 'post-1', 30)
    ).resolves.toEqual(insights);
    expect(
      refreshIntegrationService.refreshForAnalytics
    ).not.toHaveBeenCalled();
    expect(postAnalytics).toHaveBeenCalledTimes(1);

    // For non-refreshable Instagram, RefreshToken disconnects directly using the original
    // failing snapshot without reloading a concurrently reconnected token B.
    postAnalytics.mockRejectedValueOnce(
      new RefreshToken('instagram', '{}', { message: 'REVOKED' } as any)
    );

    await expect(
      service.checkPostAnalytics('org-1', 'post-1', 30, false, ['int-1'])
    ).resolves.toEqual([]);
    expect(integrationService.disconnectChannel).toHaveBeenCalledWith(
      'org-1',
      postRecord.integration
    );
    expect(
      refreshIntegrationService.refreshForAnalytics
    ).not.toHaveBeenCalled();

    // For refreshable providers, if refresh() returns a new token and the retried provider
    // call STILL throws RefreshToken, recursion stops after a single retry.
    const ytAnalytics = jest
      .fn()
      .mockRejectedValue(
        new RefreshToken('youtube', '{}', { message: 'REVOKED' } as any)
      );
    integrationManager.getSocialIntegration.mockReturnValue({
      postAnalytics: ytAnalytics,
    });
    const ytPost = {
      id: 'post-yt',
      releaseId: 'vid-1',
      integrationId: 'int-yt',
      integration: {
        id: 'int-yt',
        providerIdentifier: 'youtube',
        internalId: 'yt-chan',
        token: 'token-A',
        tokenExpiration: new Date('2030-01-01T00:00:00.000Z'),
        refreshNeeded: false,
        disabled: false,
        deletedAt: null,
        inBetweenSteps: false,
      },
    };
    postRepository.getPostById.mockResolvedValue(ytPost);
    refreshIntegrationService.refreshForAnalytics.mockResolvedValueOnce({
      accessToken: 'new-token',
    });

    await expect(
      service.checkPostAnalytics('org-1', 'post-yt', 30, false, ['int-yt'])
    ).resolves.toEqual([]);
    expect(refreshIntegrationService.refreshForAnalytics).toHaveBeenCalledTimes(
      1
    );
    expect(ytAnalytics).toHaveBeenCalledTimes(2);

    // If a concurrent reconnect already replaced token-A with token-B before the retry reload
    // (even if token-B has a past tokenExpiration), checkPostAnalytics skips refresh() and retries with token-B.
    ytAnalytics.mockReset();
    ytAnalytics
      .mockRejectedValueOnce(
        new RefreshToken('youtube', '{}', { message: 'expired' } as any)
      )
      .mockResolvedValueOnce(insights);
    postRepository.getPostById
      .mockResolvedValueOnce({
        ...ytPost,
        integration: { ...ytPost.integration, token: 'token-A' },
      })
      .mockResolvedValueOnce({
        ...ytPost,
        integration: {
          ...ytPost.integration,
          token: 'token-B',
          tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
        },
      });

    await expect(
      service.checkPostAnalytics('org-1', 'post-yt', 30, false, ['int-yt'])
    ).resolves.toEqual(insights);
    expect(refreshIntegrationService.refreshForAnalytics).toHaveBeenCalledTimes(
      1
    );
    expect(ytAnalytics).toHaveBeenNthCalledWith(
      2,
      'yt-chan',
      'token-B',
      'vid-1',
      30
    );
  });

  describe('getPostAnalyticsReport', () => {
    const views = [
      {
        label: 'Views',
        percentageChange: 0,
        data: [{ total: '1', date: '2026-12-28' }],
      },
    ];
    const postAnalytics = jest.fn();
    const mockPost = (post = {}, integration = {}) =>
      postRepository.getPostById.mockResolvedValue({
        id: 'post-1',
        releaseId: 'vid-1',
        integrationId: 'int-1',
        integration: {
          id: 'int-1',
          providerIdentifier: 'youtube',
          internalId: 'chan-1',
          token: 'token-A',
          tokenExpiration: new Date('2100-01-01T00:00:00.000Z'),
          refreshNeeded: false,
          disabled: false,
          deletedAt: null,
          inBetweenSteps: false,
          ...integration,
        },
        ...post,
      });
    const report = (allowed?: string[]) =>
      service.getPostAnalyticsReport('org-1', 'post-1', 30, allowed);
    const empty = (status: string, missingScopes: string[] = []) => ({
      analytics: [],
      status,
      missingScopes,
    });

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => undefined);
      postAnalytics.mockReset().mockResolvedValue(views);
      refreshIntegrationService.refreshForAnalytics.mockReset();
      integrationManager.getSocialIntegration.mockReturnValue({
        postAnalytics,
      });
      mockPost();
    });

    afterEach(() => jest.restoreAllMocks());

    it('returns analytics with an ok status', async () => {
      await expect(report()).resolves.toEqual({
        analytics: views,
        status: 'ok',
        missingScopes: [],
      });
    });

    it.each([
      ['not_published', { releaseId: null }, {}],
      ['unavailable', { releaseId: 'missing' }, {}],
      ['reconnect_required', { integration: null }, {}],
      ['reconnect_required', {}, { deletedAt: new Date() }],
      ['reconnect_required', {}, { refreshNeeded: true }],
      ['reconnect_required', {}, { inBetweenSteps: true }],
      ['unavailable', {}, { disabled: true }],
    ])(
      'reports %s for post %j and channel %j',
      async (status, post, channel) => {
        mockPost(post, channel);
        await expect(report()).resolves.toEqual(empty(status));
        expect(postAnalytics).not.toHaveBeenCalled();
      }
    );

    it('does not reveal whether a post outside the token channels exists', async () => {
      mockPost({ releaseId: null });
      await expect(report(['int-2'])).resolves.toEqual(empty('unavailable'));
      postRepository.getPostById.mockResolvedValue(null);
      await expect(report(['int-2'])).resolves.toEqual(empty('unavailable'));
    });

    it('reports the reason a provider gives, and keeps the plain response an empty array', async () => {
      postAnalytics.mockRejectedValue(
        new PostAnalyticsError('missing_permission', ['video.list'])
      );
      await expect(report()).resolves.toEqual(
        empty('missing_permission', ['video.list'])
      );
      await expect(
        service.checkPostAnalytics('org-1', 'post-1', 30)
      ).resolves.toEqual([]);
      expect(
        refreshIntegrationService.refreshForAnalytics
      ).not.toHaveBeenCalled();
    });

    it('reports unavailable for empty results, provider errors and unsupported providers', async () => {
      postAnalytics.mockResolvedValueOnce([]);
      await expect(report()).resolves.toEqual(empty('unavailable'));
      postAnalytics.mockRejectedValueOnce(new Error('boom'));
      await expect(report()).resolves.toEqual(empty('unavailable'));
      integrationManager.getSocialIntegration.mockReturnValue({});
      await expect(report()).resolves.toEqual(empty('unavailable'));
    });

    it('ignores a token error sent with a temporary failure', async () => {
      integrationManager.getSocialIntegration.mockReturnValue({
        supportsTokenRefresh: false,
        postAnalytics,
      });
      for (const answer of [{ isTransient: true }, { httpStatus: 503 }]) {
        mockPost();
        postAnalytics.mockRejectedValueOnce(
          Object.assign(new RefreshToken('facebook', '{}', ''), answer)
        );
        await expect(report()).resolves.toEqual(empty('unavailable'));
      }
      expect(integrationService.disconnectChannel).not.toHaveBeenCalled();
    });

    it('refreshes a rejected token once before asking for a reconnect', async () => {
      const rejected = new RefreshToken('youtube', '{}', '');
      refreshIntegrationService.refreshForAnalytics.mockResolvedValue({
        accessToken: 'token-B',
      });
      postAnalytics.mockRejectedValueOnce(rejected);
      await expect(report()).resolves.toMatchObject({ status: 'ok' });
      expect(postAnalytics).toHaveBeenLastCalledWith(
        'chan-1',
        'token-B',
        'vid-1',
        30
      );

      mockPost();
      postAnalytics.mockRejectedValue(rejected);
      await expect(report()).resolves.toEqual(empty('reconnect_required'));
      expect(
        refreshIntegrationService.refreshForAnalytics
      ).toHaveBeenCalledTimes(2);

      mockPost();
      refreshIntegrationService.refreshForAnalytics.mockResolvedValue(false);
      await expect(report()).resolves.toEqual(empty('reconnect_required'));

      refreshIntegrationService.refreshForAnalytics.mockRejectedValue(
        new Error('boom')
      );
      await expect(report()).resolves.toEqual(empty('unavailable'));
      await expect(
        service.checkPostAnalytics('org-1', 'post-1', 30)
      ).resolves.toEqual([]);
    });

    it('keeps the missing marker in the plain response', async () => {
      mockPost({ releaseId: 'missing' });
      await expect(
        service.checkPostAnalytics('org-1', 'post-1', 30)
      ).resolves.toEqual({ missing: true });
    });
  });

  it('getMissingContent returns nothing when a refresh fails temporarily', async () => {
    const missing = jest.fn();
    integrationManager.getSocialIntegration.mockReturnValue({ missing });
    postRepository.getPostById.mockResolvedValue({
      id: 'post-1',
      releaseId: 'missing',
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        providerIdentifier: 'tiktok',
        token: 'token-A',
        tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
      },
    });
    refreshIntegrationService.refreshForAnalytics.mockRejectedValue(
      new TypeError('fetch failed')
    );

    await expect(service.getMissingContent('org-1', 'post-1')).resolves.toEqual(
      []
    );
    expect(missing).not.toHaveBeenCalled();
    expect(refreshIntegrationService.refresh).not.toHaveBeenCalled();
    expect(integrationService.disconnectChannel).not.toHaveBeenCalled();
  });

  it('getMissingContent skips unavailable integrations and bounds RefreshToken retry', async () => {
    const missing = jest.fn();
    integrationManager.getSocialIntegration.mockReturnValue({
      missing,
    });

    postRepository.getPostById.mockResolvedValueOnce({
      id: 'post-1',
      releaseId: 'missing',
      integrationId: 'int-1',
      integration: {
        id: 'int-1',
        providerIdentifier: 'instagram',
        token: 'page-token',
        tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
        refreshNeeded: true,
        disabled: false,
        deletedAt: null,
        inBetweenSteps: false,
      },
    });

    await expect(service.getMissingContent('org-1', 'post-1')).resolves.toEqual(
      []
    );
    expect(integrationManager.getSocialIntegration).not.toHaveBeenCalled();
    expect(
      refreshIntegrationService.refreshForAnalytics
    ).not.toHaveBeenCalled();
    expect(missing).not.toHaveBeenCalled();

    // Active integration whose missing() throws RefreshToken even after refresh() returns a new token:
    // retries at most once and respects allowedIntegrationIds.
    missing.mockRejectedValue(
      new RefreshToken('youtube', '{}', { message: 'expired' } as any)
    );
    refreshIntegrationService.refreshForAnalytics.mockResolvedValueOnce({
      accessToken: 'fresh-token',
    });
    postRepository.getPostById.mockResolvedValue({
      id: 'post-2',
      releaseId: 'missing',
      integrationId: 'int-2',
      integration: {
        id: 'int-2',
        providerIdentifier: 'youtube',
        internalId: 'yt-1',
        token: 'old-token',
        tokenExpiration: new Date('2030-01-01T00:00:00.000Z'),
        refreshNeeded: false,
        disabled: false,
        deletedAt: null,
        inBetweenSteps: false,
      },
    });

    await expect(
      service.getMissingContent('org-1', 'post-2', false, ['int-2'])
    ).resolves.toEqual([]);
    expect(refreshIntegrationService.refreshForAnalytics).toHaveBeenCalledTimes(
      1
    );
    expect(missing).toHaveBeenCalledTimes(2);

    // If a concurrent reconnect replaced token-A with token-B (even with an expired date),
    // getMissingContent skips refresh() and retries missing() directly with token-B.
    missing.mockReset();
    missing
      .mockRejectedValueOnce(
        new RefreshToken('youtube', '{}', { message: 'expired' } as any)
      )
      .mockResolvedValueOnce([{ id: 'yt-vid', url: 'https://youtu.be/yt-vid' }]);
    postRepository.getPostById
      .mockResolvedValueOnce({
        id: 'post-2',
        releaseId: 'missing',
        integrationId: 'int-2',
        integration: {
          id: 'int-2',
          providerIdentifier: 'youtube',
          internalId: 'yt-1',
          token: 'token-A',
          tokenExpiration: new Date('2030-01-01T00:00:00.000Z'),
          refreshNeeded: false,
          disabled: false,
          deletedAt: null,
          inBetweenSteps: false,
        },
      })
      .mockResolvedValueOnce({
        id: 'post-2',
        releaseId: 'missing',
        integrationId: 'int-2',
        integration: {
          id: 'int-2',
          providerIdentifier: 'youtube',
          internalId: 'yt-1',
          token: 'token-B',
          tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
          refreshNeeded: false,
          disabled: false,
          deletedAt: null,
          inBetweenSteps: false,
        },
      });

    await expect(
      service.getMissingContent('org-1', 'post-2', false, ['int-2'])
    ).resolves.toEqual([{ id: 'yt-vid', url: 'https://youtu.be/yt-vid' }]);
    expect(refreshIntegrationService.refreshForAnalytics).toHaveBeenCalledTimes(
      1
    );
    expect(missing).toHaveBeenNthCalledWith(2, 'yt-1', 'token-B');
  });
});

import { PostsRepository } from './posts.repository';

describe('PostsRepository error diagnostics and guarded release updates', () => {
  it('stores Error.message instead of "{}" in recordPostError', async () => {
    const postModel = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'post-1',
        organizationId: 'org-1',
        integration: { providerIdentifier: 'telegram' },
      }),
      updateMany: jest.fn(),
    };
    const errorsModel = {
      create: jest.fn().mockResolvedValue({ id: 'err-1' }),
    };
    const repo = new PostsRepository(
      { model: { post: postModel } } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { model: { errors: errorsModel } } as any
    );

    await repo.recordPostError('post-1', new Error('transient 502'), [
      { id: 'post-1' },
    ]);

    expect(errorsModel.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        postId: 'post-1',
        organizationId: 'org-1',
        platform: 'telegram',
        message: 'transient 502',
      }),
    });
  });

  it('only updates releaseId/releaseURL in updatePublishedReleaseIfMatching when row matches', async () => {
    const postModel = {
      updateMany: jest
        .fn()
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 }),
    };
    const repo = new PostsRepository(
      { model: { post: postModel } } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      repo.updatePublishedReleaseIfMatching(
        'post-1',
        'v_pub_file~v2-1.123',
        '7482910384756192519',
        'https://www.tiktok.com/@creator/video/7482910384756192519'
      )
    ).resolves.toBe(true);
    expect(postModel.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'post-1',
        releaseId: 'v_pub_file~v2-1.123',
        state: 'PUBLISHED',
        deletedAt: null,
      },
      data: {
        releaseId: '7482910384756192519',
        releaseURL:
          'https://www.tiktok.com/@creator/video/7482910384756192519',
      },
    });

    await expect(
      repo.updatePublishedReleaseIfMatching(
        'post-1',
        'v_pub_file~v2-1.123',
        '7482910384756192519',
        'https://www.tiktok.com/@creator/video/7482910384756192519'
      )
    ).resolves.toBe(false);
  });
});
