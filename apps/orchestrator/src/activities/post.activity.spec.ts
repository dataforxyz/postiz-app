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

jest.mock('@temporalio/activity', () => ({
  ...jest.requireActual('@temporalio/activity'),
  activityInfo: () => ({
    workflowExecution: { workflowId: 'post_p', runId: 'original' },
  }),
}));

import { webhookTransport } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.transport';
import { YoutubeProvider } from '@gitroom/nestjs-libraries/integrations/social/youtube.provider';
import { PostActivity } from './post.activity';

describe('PostActivity queued comments', () => {
  const originalEnv = process.env;
  const grant = JSON.stringify([
    'https://www.googleapis.com/auth/youtube.force-ssl',
  ]);

  afterEach(() => {
    process.env = originalEnv;
    jest.dontMock('@temporalio/workflow');
    jest.clearAllMocks();
  });

  it.each([
    ['false', grant, 0],
    ['true', null, 0],
    ['true', 'invalid', 0],
    ['true', '["https://www.googleapis.com/auth/youtube.upload"]', 0],
    ['true', grant, 1],
  ] as const)(
    'delivers the V113 root webhook with comments enabled=%s and scopes=%s',
    async (enabled, scopes, expectedComments) => {
      process.env = { ...originalEnv, ENABLE_YOUTUBE_COMMENTS: enabled };
      const provider = new YoutubeProvider();
      const integration = {
        id: 'channel',
        organizationId: 'org',
        providerIdentifier: 'youtube',
        scopes,
      };
      const root = {
        id: 'root',
        organizationId: 'org',
        publishDate: '2025-01-01T00:00:00Z',
        state: 'QUEUE',
        settings: '{}',
        integration,
      };
      const published = [{ id: root.id, state: 'PUBLISHED' }];
      const posts = {
        waitForScheduleChange: jest.fn(),
        getPostsRecursively: jest
          .fn()
          .mockResolvedValue([root, { id: 'reply', parentPostId: root.id }]),
        getPostByForWebhookId: jest.fn().mockResolvedValue(published),
      };
      const url = 'https://juston.example/hook';
      const activity = new PostActivity(
        posts as any,
        {} as any,
        { getSocialIntegration: () => provider } as any,
        {} as any,
        {} as any,
        {
          getWebhooksForDelivery: async () => [{ url, integrations: [] }],
        } as any,
        {} as any,
        { getSubscription: async () => ({}) } as any
      );

      // Exercise the deployed workflow's decision and callback sequence
      // without a Temporal server or any provider requests.
      const activities = {
        getPost: async () => root,
        getPostsList: activity.getPostsList.bind(activity),
        isCommentable: activity.isCommentable.bind(activity),
        sendWebhooks: activity.sendWebhooks.bind(activity),
        postSocialPending: jest
          .fn()
          .mockResolvedValue([
            { status: 'success', postId: 'video', releaseURL: 'video-url' },
          ]),
        postComment: jest
          .fn()
          .mockResolvedValue([
            { status: 'success', postId: 'comment', releaseURL: 'reply-url' },
          ]),
        updatePost: jest.fn(),
        changeState: jest.fn(),
        inAppNotification: jest.fn(),
        internalPlugs: async () => [],
        globalPlugs: async () => [],
      };
      await jest.isolateModulesAsync(async () => {
        jest.doMock('@temporalio/workflow', () => ({
          ...jest.requireActual('@temporalio/common'),
          proxyActivities: () => activities,
          defineSignal: (name: string) => name,
          setHandler: jest.fn(),
          sleep: jest.fn(),
        }));
        const { postWorkflowV113 } = await import(
          '../workflows/post-workflows/post.workflow.v1.1.3'
        );
        await postWorkflowV113({
          taskQueue: 'youtube',
          postId: root.id,
          organizationId: root.organizationId,
        });
      });
      expect(posts.getPostsRecursively).toHaveBeenCalledWith(
        'root',
        true,
        'org'
      );
      expect(activities.postSocialPending).toHaveBeenCalledTimes(1);
      expect(activities.postComment).toHaveBeenCalledTimes(expectedComments);
      expect(activities.updatePost).toHaveBeenCalledWith(
        'root',
        'video',
        'video-url'
      );
      expect(activities.changeState).not.toHaveBeenCalled();
      expect(posts.getPostByForWebhookId).toHaveBeenCalledWith(
        'root',
        'channel',
        'org',
        'internal'
      );
      expect(webhookTransport.sendJson).toHaveBeenCalledTimes(1);
      expect(webhookTransport.sendJson).toHaveBeenCalledWith(url, published);
    }
  );
});

describe('PostActivity missing post sweep', () => {
  it('rechecks queued rows before signalling the current workflow version', async () => {
    const posts = {
      searchForMissingThreeHoursPosts: jest.fn().mockResolvedValue(
        ['published', 'gone', 'due'].map((id) => ({
          id,
          organizationId: 'org',
          integration: { providerIdentifier: 'example-page' },
        }))
      ),
      getPostState: jest
        .fn()
        .mockResolvedValueOnce({ state: 'PUBLISHED' })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ state: 'QUEUE' }),
    };
    const signalWithStart = jest.fn();
    const temporal = {
      client: { getRawClient: () => ({ workflow: { signalWithStart } }) },
    };
    const activity = new PostActivity(
      posts as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      temporal as any,
      {} as any
    );
    await activity.searchForMissingThreeHoursPosts();
    expect(signalWithStart).toHaveBeenCalledTimes(1);
    expect(signalWithStart).toHaveBeenCalledWith(
      'postWorkflowV113',
      expect.objectContaining({
        workflowId: 'post_due',
        workflowIdConflictPolicy: 'USE_EXISTING',
        signal: 'poke',
        args: [{ organizationId: 'org', postId: 'due', taskQueue: 'example' }],
      })
    );
  });
});

describe('PostActivity workflow compatibility', () => {
  it.each(['TERMINATED', 'RUNNING'])(
    'checks the legacy run after a calendar move finishes with the original %s',
    async (status) => {
      const integration = {
        id: 'channel',
        organizationId: 'org',
        providerIdentifier: 'example',
      };
      let current = 'RUNNING';
      const posts = {
        updateTags: async () => [],
        waitForScheduleChange: jest.fn(async () => {
          current = status;
        }),
      };
      const getWorkflowHandle = jest.fn(async () => ({
        describe: async () => ({ status: { name: current } }),
      }));
      const provider = { post: jest.fn().mockResolvedValue([]) };
      const activity = new PostActivity(
        posts as any,
        {} as any,
        { getSocialIntegration: () => provider } as any,
        { decryptTokens: async () => integration } as any,
        {} as any,
        {} as any,
        { client: { getWorkflowHandle } } as any,
        { getSubscription: async () => ({}) } as any
      );
      const publish = activity.postSocial(integration as any, [
        { id: 'p' } as any,
      ]);
      if (status === 'RUNNING') {
        await expect(publish).resolves.toEqual([]);
        expect(provider.post).toHaveBeenCalledTimes(1);
      } else {
        await expect(publish).rejects.toMatchObject({ type: 'bad_body' });
        expect(provider.post).not.toHaveBeenCalled();
      }
      expect(posts.waitForScheduleChange).toHaveBeenCalledWith('org', 'p');
      expect(getWorkflowHandle).toHaveBeenCalledWith('post_p', 'original');
    }
  );

  it.each(['pending', 'success'])(
    'waits for a saved root before starting a streak for a %s result from postSocialPending',
    async (status) => {
      const integration = {
        id: 'channel',
        organizationId: 'org',
        providerIdentifier: 'example',
      };
      const response = [
        { id: 'post', status, pendingData: { prepared: true } },
      ];
      const posts = {
        updateTags: async () => [],
        updatePost: jest
          .fn()
          .mockRejectedValueOnce(new Error('not saved'))
          .mockResolvedValueOnce({ organizationId: 'org', parentPostId: null })
          .mockResolvedValueOnce({
            organizationId: 'org',
            parentPostId: 'post',
          }),
      };
      const workflow = {
        getHandle: jest.fn(() => ({ describe: async () => undefined })),
        start: jest.fn(),
      };
      const activity = new PostActivity(
        posts as any,
        {} as any,
        {
          getSocialIntegration: () => ({ postPending: async () => response }),
        } as any,
        { decryptTokens: async () => integration } as any,
        {} as any,
        {} as any,
        { client: { getRawClient: () => ({ workflow }) } } as any,
        { getSubscription: async () => ({}) } as any
      );
      await expect(
        activity.postSocialPending(integration as any, [])
      ).resolves.toEqual(response);
      expect(workflow.getHandle).not.toHaveBeenCalled();
      await expect(activity.updatePost('post', 'id', 'url')).rejects.toThrow(
        'not saved'
      );
      expect(workflow.getHandle).not.toHaveBeenCalled();

      await activity.updatePost('post', 'id', 'url');
      await activity.updatePost('comment', 'reply', 'reply-url');
      expect(workflow.getHandle).toHaveBeenCalledTimes(1);
      expect(workflow.start).toHaveBeenCalledTimes(1);
      expect(workflow.start).toHaveBeenCalledWith(
        'streakWorkflowV2',
        expect.objectContaining({
          args: [{ organizationId: 'org' }],
          workflowId: 'streak_org',
          workflowIdConflictPolicy: 'USE_EXISTING',
        })
      );
    }
  );

  it.each([
    ['streakWorkflow', 'TERMINATE_EXISTING'],
    ['streakWorkflowV2', undefined],
    [undefined, 'USE_EXISTING'],
  ])(
    'renews only the old streak timer after a publication with %p running',
    async (type, policy) => {
      const integration = {
        id: 'channel',
        organizationId: 'org',
        providerIdentifier: 'example',
      };
      const published = [{ id: 'post', postId: 'release', releaseURL: 'url' }];
      const provider = {
        post: jest.fn().mockResolvedValue(published),
        postPending: jest.fn(),
      };
      const workflow = {
        getHandle: jest.fn(() => ({
          describe: async () =>
            type ? { type, status: { name: 'RUNNING' } } : undefined,
        })),
        start: jest.fn().mockRejectedValue(new Error('best effort')),
      };
      const activity = new PostActivity(
        { updateTags: async () => [] } as any,
        {} as any,
        { getSocialIntegration: () => provider } as any,
        { decryptTokens: async () => integration } as any,
        {} as any,
        {} as any,
        { client: { getRawClient: () => ({ workflow }) } } as any,
        { getSubscription: async () => ({}) } as any
      );
      await expect(
        activity.postSocial(integration as any, [])
      ).resolves.toEqual(published);
      expect(provider.post).toHaveBeenCalledTimes(1);
      expect(provider.postPending).not.toHaveBeenCalled();
      expect(workflow.getHandle).toHaveBeenCalledWith('streak_org');
      if (policy) {
        expect(workflow.start).toHaveBeenCalledWith(
          'streakWorkflowV2',
          expect.objectContaining({
            workflowId: 'streak_org',
            workflowIdConflictPolicy: policy,
          })
        );
      } else {
        expect(workflow.start).not.toHaveBeenCalled();
      }
    }
  );
});

describe('PostActivity recurring recovery', () => {
  const now = Date.parse('2026-11-07T12:00:00Z');
  const anchor = new Date(now - 3 * 60 * 60 * 1000);
  const previousStripe = process.env.STRIPE_SECRET_KEY;

  beforeEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    jest.spyOn(Date, 'now').mockReturnValue(now);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (previousStripe === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousStripe;
  });

  it.each([
    ['missed first publication', 'QUEUE', null, anchor],
    [
      'already-published recurring anchor',
      'QUEUE',
      'provider-publication',
      new Date(anchor.getTime() + 24 * 60 * 60 * 1000),
    ],
    ['running repeat chain', 'PUBLISHED', 'provider-publication', anchor],
  ])(
    'preserves recovery semantics for %s',
    async (_name, state, releaseId, expectedDate) => {
      const root = {
        id: 'recurring-root',
        state,
        releaseId,
        publishDate: anchor,
        intervalInDays: 1,
        deletedAt: null,
      };
      const comment = {
        id: 'comment',
        publishDate: anchor,
        parentPostId: root.id,
      };
      const posts = {
        waitForScheduleChange: jest.fn(),
        getPostById: jest.fn().mockResolvedValue(root),
        getPostsRecursively: jest.fn().mockResolvedValue([root, comment]),
      };
      const activity = new PostActivity(
        posts as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any
      );
      expect(await activity.getPost('org', root.id)).toMatchObject({
        publishDate: expectedDate,
      });
      const rows = await activity.getPostsList('org', root.id);
      expect(posts.waitForScheduleChange).toHaveBeenCalledTimes(2);
      expect(
        posts.waitForScheduleChange.mock.invocationCallOrder[0]
      ).toBeLessThan(posts.getPostById.mock.invocationCallOrder[0]);
      expect(
        posts.waitForScheduleChange.mock.invocationCallOrder[1]
      ).toBeLessThan(posts.getPostsRecursively.mock.invocationCallOrder[0]);
      expect(rows[0]).toMatchObject({ publishDate: expectedDate });
      expect(rows[1]).toMatchObject({ id: comment.id, publishDate: anchor });
      expect(root.publishDate).toEqual(anchor);
    }
  );
});

describe('PostActivity customer webhook delivery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips a legacy webhook if there is no unique matching publication', async () => {
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const activity = new PostActivity(
        { getPostByForWebhookId: async () => [] } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          getWebhooksForDelivery: async () => [
            { url: 'https://webhook.example/post', integrations: [] },
          ],
        } as any,
        {} as any,
        {} as any
      );
      await activity.sendWebhooks('missing', 'org', 'channel');
      expect(warning).toHaveBeenCalled();
      expect(webhookTransport.sendJson).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it('skips this instance and lets other destinations finish after a delivery failure', async () => {
    const original = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://instance.example';
    try {
      const posts = {
        getPostByForWebhookId: jest.fn().mockResolvedValue([{ id: 'post' }]),
      };
      const webhooks = {
        getWebhooksForDelivery: jest.fn().mockResolvedValue(
          ['instance', 'fails', 'works'].map((host) => ({
            url: 'https://' + host + '.example/hook',
            integrations: [],
          }))
        ),
      };
      const send = jest.mocked(webhookTransport.sendJson);
      send.mockRejectedValueOnce(new Error('fixture'));
      const activity = new PostActivity(
        posts as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        webhooks as any,
        {} as any,
        {} as any
      );
      await activity.sendWebhooks('release', 'org', 'channel');
      expect(posts.getPostByForWebhookId).toHaveBeenCalledWith(
        'release',
        'channel',
        'org',
        'release'
      );
      expect(send.mock.calls.map(([url]) => url)).toEqual([
        'https://fails.example/hook',
        'https://works.example/hook',
      ]);
    } finally {
      if (original === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = original;
    }
  });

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

    await activity.sendWebhooks('post-1', 'org-1', 'integration-1', 'internal');

    expect(webhookService.getWebhooksForDelivery).toHaveBeenCalledWith('org-1');
    expect(postService.getPostByForWebhookId).toHaveBeenCalledWith(
      'post-1',
      'integration-1',
      'org-1',
      'internal'
    );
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

    await activity.recordPostError('post-1', 'transient failure', [
      { id: 'post-1' },
    ]);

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
        integrationId: 'int-1',
        releaseURL: 'https://www.tiktok.com/@creator',
        publishedAt: new Date('2026-11-01T00:00:00Z'),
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
      'https://www.tiktok.com/@fresh_creator/video/7482910384756192519',
      {
        organizationId: 'org-1',
        integrationId: 'int-1',
        releaseURL: 'https://www.tiktok.com/@creator',
        publishedAt: new Date('2026-11-01T00:00:00Z'),
      }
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
        integrationId: 'int-1',
        releaseURL: 'https://www.tiktok.com/@creator',
        publishedAt: new Date('2026-11-01T00:00:00Z'),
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
        integrationId: 'int-1',
        releaseURL: 'https://www.tiktok.com/@creator',
        publishedAt: new Date('2026-11-01T00:00:00Z'),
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
