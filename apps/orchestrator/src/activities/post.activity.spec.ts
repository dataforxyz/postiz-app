jest.mock('@gitroom/nestjs-libraries/dtos/webhooks/webhook.transport', () => ({
  webhookTransport: { sendJson: jest.fn() },
}));

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/posts/posts.service',
  () => ({ PostsService: class {} })
);

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service',
  () => ({ NotificationService: class {} })
);

jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);

jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service',
  () => ({ WebhooksService: class {} })
);

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);

jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));

import { webhookTransport } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.transport';
import { PostActivity } from './post.activity';

describe('PostActivity customer webhook delivery', () => {
  it('uses the hardened transport with the unchanged payload and filtering', async () => {
    const post = [
      {
        id: 'post-1',
        state: 'PUBLISHED',
        content: 'legacy webhook payload',
      },
    ];
    const postService = {
      getPostByForWebhookId: jest.fn().mockResolvedValue(post),
    };
    const webhookService = {
      getWebhooksForDelivery: jest.fn().mockResolvedValue([
        { id: 'all', url: 'https://all.example/hook', integrations: [] },
        {
          id: 'matching',
          url: 'https://matching.example/hook',
          integrations: [{ integration: { id: 'integration-1' } }],
        },
        {
          id: 'other',
          url: 'https://other.example/hook',
          integrations: [{ integration: { id: 'integration-2' } }],
        },
      ]),
    };
    const sendJson = jest.mocked(webhookTransport.sendJson);
    sendJson.mockResolvedValue({
      ok: true,
      destination: 'https://all.example',
      status: 200,
    });
    const activity = new PostActivity(
      postService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      webhookService as any,
      {} as any,
      {} as any
    );

    await activity.sendWebhooks('post-1', 'org-1', 'integration-1');

    expect(webhookService.getWebhooksForDelivery).toHaveBeenCalledWith('org-1');
    expect(postService.getPostByForWebhookId).toHaveBeenCalledWith('post-1');
    expect(sendJson).toHaveBeenCalledTimes(2);
    expect(sendJson).toHaveBeenCalledWith('https://all.example/hook', post);
    expect(sendJson).toHaveBeenCalledWith(
      'https://matching.example/hook',
      post
    );
    expect(sendJson).not.toHaveBeenCalledWith(
      'https://other.example/hook',
      expect.anything()
    );
  });
});

describe('PostActivity error recording and TikTok video ID lookup', () => {
  it('delegates recordPostError to PostsService without changing post state', async () => {
    const postService = {
      recordPostError: jest.fn().mockResolvedValue(undefined),
      changeState: jest.fn(),
    };
    const activity = new PostActivity(
      postService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await activity.recordPostError('post-1', 'transient failure', [{ id: 'post-1' }]);

    expect(postService.recordPostError).toHaveBeenCalledWith(
      'post-1',
      'transient failure',
      [{ id: 'post-1' }]
    );
    expect(postService.changeState).not.toHaveBeenCalled();
  });

  it('reloads integration and performs guarded update when TikTok video ID resolves', async () => {
    const postService = {
      getPostById: jest.fn().mockResolvedValue({
        id: 'post-1',
        state: 'PUBLISHED',
        deletedAt: null,
        releaseId: 'v_pub_file~v2-1.abc',
      }),
      updatePublishedReleaseIfMatching: jest.fn().mockResolvedValue(true),
    };
    const integrationService = {
      getIntegrationById: jest.fn().mockResolvedValue({
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'tiktok',
        profile: 'fresh_creator',
        token: 'fresh-tok',
        deletedAt: null,
        disabled: false,
        refreshNeeded: false,
      }),
    };
    const resolvePublishedPost = jest.fn().mockResolvedValue({
      id: '7482910384756192519',
      url: 'https://www.tiktok.com/@fresh_creator/video/7482910384756192519',
    });
    const integrationManager = {
      getSocialIntegration: jest.fn().mockReturnValue({ resolvePublishedPost }),
    };
    const activity = new PostActivity(
      postService as any,
      {} as any,
      integrationManager as any,
      integrationService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    const resolved = await activity.resolveTikTokPostId(
      {
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'tiktok',
        profile: 'stale_creator',
        token: 'stale-tok',
      } as any,
      'post-1',
      'v_pub_file~v2-1.abc',
      false
    );

    expect(integrationService.getIntegrationById).toHaveBeenCalledWith(
      'org-1',
      'int-1'
    );
    expect(resolvePublishedPost).toHaveBeenCalledWith(
      'fresh_creator',
      'v_pub_file~v2-1.abc',
      'fresh-tok',
      false
    );
    expect(postService.updatePublishedReleaseIfMatching).toHaveBeenCalledWith(
      'post-1',
      'v_pub_file~v2-1.abc',
      '7482910384756192519',
      'https://www.tiktok.com/@fresh_creator/video/7482910384756192519'
    );
    expect(resolved).toEqual({
      status: 'resolved',
      id: '7482910384756192519',
      url: 'https://www.tiktok.com/@fresh_creator/video/7482910384756192519',
    });
  });

  it('returns stale without calling TikTok when post was deleted, re-queued, or releaseId changed', async () => {
    const postService = {
      getPostById: jest.fn().mockResolvedValue({
        id: 'post-1',
        state: 'QUEUE',
        deletedAt: null,
        releaseId: null,
      }),
      updatePublishedReleaseIfMatching: jest.fn(),
    };
    const integrationService = {
      getIntegrationById: jest.fn(),
    };
    const resolvePublishedPost = jest.fn();
    const integrationManager = {
      getSocialIntegration: jest.fn().mockReturnValue({ resolvePublishedPost }),
    };
    const activity = new PostActivity(
      postService as any,
      {} as any,
      integrationManager as any,
      integrationService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      activity.resolveTikTokPostId(
        {
          id: 'int-1',
          organizationId: 'org-1',
          providerIdentifier: 'tiktok',
          profile: 'creator',
          token: 'tok-1',
        } as any,
        'post-1',
        'v_pub_file~v2-1.abc',
        false
      )
    ).resolves.toEqual({ status: 'stale' });
    expect(integrationService.getIntegrationById).not.toHaveBeenCalled();
    expect(resolvePublishedPost).not.toHaveBeenCalled();
    expect(postService.updatePublishedReleaseIfMatching).not.toHaveBeenCalled();
  });

  it('returns stale when compare-and-set update matches 0 rows', async () => {
    const postService = {
      getPostById: jest.fn().mockResolvedValue({
        id: 'post-1',
        state: 'PUBLISHED',
        deletedAt: null,
        releaseId: 'v_pub_file~v2-1.abc',
      }),
      updatePublishedReleaseIfMatching: jest.fn().mockResolvedValue(false),
    };
    const integrationService = {
      getIntegrationById: jest.fn().mockResolvedValue({
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'tiktok',
        profile: 'creator',
        token: 'tok-1',
        deletedAt: null,
        disabled: false,
        refreshNeeded: false,
      }),
    };
    const integrationManager = {
      getSocialIntegration: jest.fn().mockReturnValue({
        resolvePublishedPost: jest.fn().mockResolvedValue({
          id: '7482910384756192519',
          url: 'https://www.tiktok.com/@creator/video/7482910384756192519',
        }),
      }),
    };
    const activity = new PostActivity(
      postService as any,
      {} as any,
      integrationManager as any,
      integrationService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      activity.resolveTikTokPostId(
        {
          id: 'int-1',
          organizationId: 'org-1',
          providerIdentifier: 'tiktok',
          profile: 'creator',
          token: 'tok-1',
        } as any,
        'post-1',
        'v_pub_file~v2-1.abc',
        false
      )
    ).resolves.toEqual({ status: 'stale' });
  });

  it('returns pending without updating post when TikTok video ID is not yet available', async () => {
    const postService = {
      getPostById: jest.fn().mockResolvedValue({
        id: 'post-1',
        state: 'PUBLISHED',
        deletedAt: null,
        releaseId: 'v_pub_file~v2-1.abc',
      }),
      updatePublishedReleaseIfMatching: jest.fn(),
    };
    const integrationService = {
      getIntegrationById: jest.fn().mockResolvedValue({
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'tiktok',
        profile: 'creator',
        token: 'tok-1',
        deletedAt: null,
        disabled: false,
        refreshNeeded: false,
      }),
    };
    const integrationManager = {
      getSocialIntegration: jest.fn().mockReturnValue({
        resolvePublishedPost: jest.fn().mockResolvedValue(null),
      }),
    };
    const activity = new PostActivity(
      postService as any,
      {} as any,
      integrationManager as any,
      integrationService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      activity.resolveTikTokPostId(
        {
          id: 'int-1',
          organizationId: 'org-1',
          providerIdentifier: 'tiktok',
          profile: 'creator',
          token: 'tok-1',
        } as any,
        'post-1',
        'v_pub_file~v2-1.abc',
        false
      )
    ).resolves.toEqual({ status: 'pending' });
    expect(postService.updatePublishedReleaseIfMatching).not.toHaveBeenCalled();
  });
});
