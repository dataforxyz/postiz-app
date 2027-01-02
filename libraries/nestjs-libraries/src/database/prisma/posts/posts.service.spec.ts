jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(), set: jest.fn() },
}));

jest.mock('@gitroom/nestjs-libraries/openai/extract.content.service', () => ({
  fetchLinkPreview: jest.fn(),
}));

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/automations/automation.service',
  () => ({
    AutomationService: class {},
  })
);

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({
    OrganizationService: class {},
  })
);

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
import { YoutubeProvider } from '@gitroom/nestjs-libraries/integrations/social/youtube.provider';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { PostsService } from './posts.service';

describe('PostsService', () => {
  const postRepository = {
    getPostById: jest.fn(),
    getPost: jest.fn(),
    changeState: jest.fn(),
    changeDate: jest.fn(),
    updatePublishedReleaseIfMatching: jest.fn(),
    updateResolvedRelease: jest.fn(),
    countPostsOutsideScope: jest.fn().mockResolvedValue(0),
    getPosts: jest.fn(),
    createOrUpdatePost: jest.fn(),
  };
  function mockDateWrite(result: unknown) {
    postRepository.changeDate.mockImplementationOnce(
      async (_org, _id, _date, _original, _action, _scope, start) => {
        if (start) {
          await start(Date.now() + 5000);
        }
        return result;
      }
    );
  }
  const withDeadline = jest.fn(
    (_deadline: number, start: () => Promise<void>) => start()
  );
  const integrationManager = {
    getSocialIntegration: jest.fn(),
  };
  const integrationService = {
    disconnectChannel: jest.fn(),
    getIntegrationById: jest.fn(),
    withPeriodTotals: (data: unknown) => data,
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
        withDeadline,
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
      withDeadline,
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
      refreshIntegrationService as any,
      {} as any,
      {} as any
    );
  });

  describe('channel comment permissions', () => {
    const originalEnv = process.env;
    const grant = JSON.stringify([
      'https://www.googleapis.com/auth/youtube.force-ssl',
    ]);
    const channel = {
      id: 'channel',
      name: 'Channel',
      providerIdentifier: 'youtube',
      scopes: null,
    };
    const video = { content: 'Video', image: [{ path: 'video.mp4' }] };
    const comment = { content: 'Comment' };
    const settings = { type: 'public', title: 'Video' };

    beforeEach(() => {
      process.env = { ...originalEnv, ENABLE_YOUTUBE_COMMENTS: 'true' };
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    it.each([
      ['false', grant, /disabled/],
      ['true', null, /Reconnect/],
      ['true', 'invalid', /Reconnect/],
      [
        'true',
        '["https://www.googleapis.com/auth/youtube.upload"]',
        /Reconnect/,
      ],
      ['true', grant, true],
    ] as const)(
      'validates comments using only stored permissions with the flag %s and grants %s',
      async (enabled, scopes, expected) => {
        process.env.ENABLE_YOUTUBE_COMMENTS = enabled;
        integrationManager.getSocialIntegration.mockReturnValueOnce(
          new YoutubeProvider()
        );
        integrationService.getIntegrationById.mockResolvedValueOnce({
          ...channel,
          scopes,
        });
        const submitted = { id: channel.id, scopes: grant };
        const [result] = await service.validatePosts('org', [
          { integration: submitted, settings, value: [video, comment] },
        ]);
        expect(integrationService.getIntegrationById).toHaveBeenCalledWith(
          'org',
          channel.id
        );
        expect(result.errors).toEqual(
          expected === true ? true : expect.stringMatching(expected)
        );
        expect(result).not.toHaveProperty('scopes');
      }
    );

    it('allows a video without comments on an older channel', async () => {
      integrationManager.getSocialIntegration.mockReturnValueOnce(
        new YoutubeProvider()
      );
      integrationService.getIntegrationById.mockResolvedValueOnce(channel);
      await expect(
        service.validatePosts('org', [
          { integration: { id: channel.id }, settings, value: [video] },
        ])
      ).resolves.toMatchObject([{ valid: true, errors: true }]);
    });

    it.each(['status', 'date'])(
      'blocks scheduling a saved thread before changing its %s',
      async (route) => {
        integrationManager.getSocialIntegration.mockReturnValueOnce(
          new YoutubeProvider()
        );
        postRepository.getPostById.mockResolvedValueOnce({
          id: 'root',
          integrationId: channel.id,
          integration: channel,
          state: route === 'status' ? 'DRAFT' : 'ERROR',
        });
        postRepository.getPost.mockResolvedValueOnce({
          childrenPost: [{ id: 'reply' }],
        });
        const scope = [channel.id];
        await expect(
          route === 'status'
            ? service.changePostStatus('org', 'root', 'schedule', scope)
            : service.changeDate('org', 'root', '2099-01-01', 'schedule', scope)
        ).rejects.toThrow(/Reconnect/);
        expect(postRepository.getPost).toHaveBeenCalledWith(
          'root',
          false,
          'org',
          true,
          scope
        );
        expect(postRepository.changeState).not.toHaveBeenCalled();
        expect(postRepository.changeDate).not.toHaveBeenCalled();
        expect(rawWorkflowStart).not.toHaveBeenCalled();
      }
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
      service.changePostStatus('org-1', 'post-1', 'schedule', ['integration-1'])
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
      service.changePostStatus('org-1', 'post-1', 'schedule', ['integration-1'])
    ).rejects.toThrow(BadRequestException);

    expect(postRepository.changeState).not.toHaveBeenCalled();
  });

  it('preserves recurrence and all post content during a scoped settings update', async () => {
    const root = {
      id: 'post-1',
      parentPostId: null,
      state: 'QUEUE',
      publishDate: new Date('2030-01-01T12:00:00.000Z'),
      integrationId: 'integration-1',
      integration: {
        id: 'integration-1',
        providerIdentifier: 'x',
        name: 'X',
      },
      group: 'group-1',
      intervalInDays: 7,
      settings: JSON.stringify({ oldSetting: true }),
      tags: [{ tag: { name: 'announcement' } }],
      content: 'main post',
      image: JSON.stringify([{ path: 'https://media.example/main.png' }]),
      delay: 0,
    };
    const comment = {
      id: 'post-2',
      parentPostId: 'post-1',
      integrationId: 'integration-1',
      content: 'thread reply',
      image: JSON.stringify([{ path: 'https://media.example/reply.png' }]),
      delay: 30,
    };
    jest
      .spyOn(service, 'getPostsRecursively')
      .mockResolvedValue([root, comment] as any);
    jest.spyOn(service, 'validatePosts').mockResolvedValue([
      {
        emptyContent: false,
        valid: true,
        errors: true,
        tooLong: false,
      } as any,
    ]);
    const createPost = jest
      .spyOn(service, 'createPost')
      .mockResolvedValue([{ postId: 'post-1' }] as any);

    await expect(
      service.updatePostSettings(
        'org-1',
        'post-1',
        { newSetting: 'value' },
        'API',
        ['integration-1']
      )
    ).resolves.toEqual({
      postId: 'post-1',
      publishDate: '2030-01-01T12:00:00',
    });

    const [orgId, payload, creationMethod, scope, preserveGroup] =
      createPost.mock.calls[0];
    expect(orgId).toBe('org-1');
    expect(creationMethod).toBe('API');
    expect(scope).toEqual(['integration-1']);
    expect(preserveGroup).toBe(true);
    expect(payload).toMatchObject({
      date: '2030-01-01T12:00:00',
      inter: 7,
      type: 'update',
      tags: [{ value: 'announcement', label: 'announcement' }],
      posts: [
        {
          group: 'group-1',
          settings: { oldSetting: true, newSetting: 'value', __type: 'x' },
          value: [
            {
              content: 'main post',
              image: [{ path: 'https://media.example/main.png' }],
            },
            {
              content: 'thread reply',
              image: [{ path: 'https://media.example/reply.png' }],
              delay: 30,
            },
          ],
        },
      ],
    });
  });

  it('rejects settings updates outside the allowed integration scope', async () => {
    jest.spyOn(service, 'getPostsRecursively').mockResolvedValue([
      {
        id: 'post-1',
        parentPostId: null,
        integrationId: 'foreign-integration',
        state: 'DRAFT',
      } as any,
    ]);
    const createPost = jest.spyOn(service, 'createPost');

    await expect(
      service.updatePostSettings(
        'org-1',
        'post-1',
        { title: 'No access' },
        'MCP',
        ['integration-1']
      )
    ).rejects.toThrow('Post not found');

    expect(createPost).not.toHaveBeenCalled();
  });

  it('checks the whole batch before writing or scheduling any channel', async () => {
    postRepository.countPostsOutsideScope
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);
    const posts = ['first', 'unavailable'].map((id) => ({
      integration: { id: 'allowed' },
      group: 'group-' + id,
      value: [{ id, content: 'unchanged' }],
      settings: { __type: 'x' },
    }));
    await expect(
      service.createPost('org', { posts } as any, 'API', ['allowed'])
    ).rejects.toThrow('Post not found');
    expect(postRepository.countPostsOutsideScope).toHaveBeenLastCalledWith(
      'org',
      ['unavailable'],
      'group-unavailable',
      ['allowed']
    );
    expect(postRepository.createOrUpdatePost).not.toHaveBeenCalled();
    expect(rawWorkflowStart).not.toHaveBeenCalled();
  });

  it('requests scoped rows before pagination and returns only public attachment fields', async () => {
    const query = { includeAttachments: true, page: 0 } as any;
    postRepository.getPosts.mockResolvedValue([
      { id: 'b', publishDate: '2027-02-01', image: 'invalid' },
      {
        id: 'a',
        publishDate: '2027-02-01',
        image: JSON.stringify([
          { path: '/media.jpg', alt: 'description', other: 'private' },
          {},
        ]),
      },
    ]);
    await expect(
      service.getPostsPage('org', query, 1, ['x'], ['allowed'])
    ).resolves.toEqual({
      page: 0,
      limit: 1,
      total: 2,
      hasMore: true,
      posts: [
        {
          id: 'a',
          publishDate: '2027-02-01',
          attachments: [{ path: '/media.jpg', alt: 'description' }],
        },
      ],
    });
    expect(postRepository.getPosts).toHaveBeenCalledWith(
      'org',
      query,
      ['allowed'],
      true,
      ['x']
    );
  });

  it('replaces the main workflow atomically and cleans up repeat children', async () => {
    rawWorkflowList.mockReturnValue(
      (async function* () {
        yield { workflowId: 'post_42', runId: 'old-main' };
        yield { workflowId: 'post_42_child', runId: 'old-child' };
        // An unpinned handle could point at a replacement by cleanup time.
        yield { workflowId: 'post_42_unpinned' };
      })()
    );
    const terminate = jest.fn();
    getWorkflowHandle.mockResolvedValue({
      describe: () => ({ status: { name: 'RUNNING' } }),
      terminate,
    });
    await service.startWorkflow('linkedin', '42', 'org', 'QUEUE');
    expect(getWorkflowHandle).toHaveBeenCalledTimes(1);
    expect(getWorkflowHandle).toHaveBeenCalledWith(
      'post_42_child',
      'old-child'
    );
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate.mock.invocationCallOrder[0]).toBeGreaterThan(
      rawWorkflowStart.mock.invocationCallOrder[0]
    );
    expect(rawWorkflowStart).toHaveBeenCalledWith(
      'postWorkflowV113',
      expect.objectContaining({
        workflowId: 'post_42',
        workflowIdConflictPolicy: 'TERMINATE_EXISTING',
        args: [{ organizationId: 'org', postId: '42', taskQueue: 'linkedin' }],
      })
    );
  });

  it('keeps the old repeat run when a failed reschedule restores a published post', async () => {
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});
    const previous = {
      id: '42',
      organizationId: 'org',
      integrationId: 'channel',
      integration: { providerIdentifier: 'x' },
      state: 'PUBLISHED',
      intervalInDays: 7,
      publishDate: new Date(0),
      releaseId: 'old-release',
      releaseURL: 'old-url',
      note: 'note',
    };
    const changed = {
      ...previous,
      state: 'QUEUE',
      publishDate: new Date('2099-04-01T12:00:00Z'),
      releaseId: null,
      releaseURL: null,
      note: null,
    };
    postRepository.getPostById.mockResolvedValueOnce(previous);
    mockDateWrite(changed);
    rawWorkflowList.mockReturnValueOnce([
      { workflowId: 'post_42_child', runId: 'old-child' },
    ]);
    rawWorkflowStart.mockRejectedValueOnce(new Error('temporal unavailable'));

    await expect(
      service.changeDate('org', '42', changed.publishDate.toISOString())
    ).rejects.toThrow(ServiceUnavailableException);

    expect(getWorkflowHandle).not.toHaveBeenCalled();
    expect(withDeadline).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Function)
    );
  });

  it('keeps a successful reschedule if an old repeat run cannot be stopped', async () => {
    const warn = jest
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => {});
    postRepository.getPostById.mockResolvedValueOnce({
      id: '42',
      state: 'QUEUE',
      integration: { providerIdentifier: 'x' },
    });
    const changed = { id: '42', publishDate: new Date('2099-04-01T12:00:00Z') };
    mockDateWrite(changed);
    rawWorkflowList.mockReturnValueOnce([
      { workflowId: 'post_42_child', runId: 'old-child' },
    ]);
    getWorkflowHandle.mockRejectedValueOnce(new Error('run has closed'));

    await expect(
      service.changeDate('org', '42', changed.publishDate.toISOString())
    ).resolves.toBe(changed);
    expect(rawWorkflowStart).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('run has closed')
    );
    expect(withDeadline).toHaveBeenCalledTimes(1);
  });

  it('leaves an overdue queued upload alone while it awaits confirmation', async () => {
    postRepository.getPostById.mockResolvedValueOnce({
      id: 'p',
      state: 'QUEUE',
      publishDate: new Date(0),
    });
    await expect(
      service.changeDate('org', 'p', '2099-03-02T13:00:00Z', 'update')
    ).rejects.toThrow('already due');
    expect(postRepository.changeDate).not.toHaveBeenCalled();
    expect(rawWorkflowStart).not.toHaveBeenCalled();
  });

  it('does not replace a run when publication wins the calendar edit race', async () => {
    postRepository.getPostById.mockResolvedValueOnce({
      id: 'p',
      state: 'QUEUE',
      publishDate: new Date('2099-01-01T12:00:00Z'),
      integration: { providerIdentifier: 'example' },
    });
    postRepository.changeDate.mockRejectedValueOnce({ code: 'P2025' });
    await expect(
      service.changeDate('org', 'p', '2099-03-02T13:00:00Z', 'update')
    ).rejects.toMatchObject({ status: 409 });
    expect(rawWorkflowStart).not.toHaveBeenCalled();
  });

  it('leaves confirmation running if the original timer fires during an edit', async () => {
    const due = new Date('2099-01-01T12:00:00Z');
    const previous = {
      id: 'p',
      state: 'QUEUE',
      publishDate: due,
      integration: { providerIdentifier: 'example' },
    };
    const moved = {
      ...previous,
      publishDate: new Date('2099-02-01T12:00:00Z'),
    };
    postRepository.getPostById.mockResolvedValueOnce(previous);
    mockDateWrite(moved);
    jest.useFakeTimers().setSystemTime(due.getTime() - 1000);
    try {
      rawWorkflowList.mockReturnValueOnce(
        (async function* () {
          jest.setSystemTime(due);
          yield { workflowId: 'post_p', runId: 'original' };
        })()
      );
      await expect(
        service.changeDate(
          'org',
          'p',
          moved.publishDate.toISOString(),
          'update'
        )
      ).rejects.toMatchObject({ status: 409 });
      expect(withDeadline).not.toHaveBeenCalled();
      expect(rawWorkflowList.mock.invocationCallOrder[0]).toBeLessThan(
        postRepository.changeDate.mock.invocationCallOrder[0]
      );
      expect(rawWorkflowStart).not.toHaveBeenCalled();
      expect(getWorkflowHandle).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['DRAFT', 'QUEUE'])(
    'preserves %s state when moving an unpublished post',
    async (state) => {
      const root = {
        id: 'p',
        state,
        integrationId: 'a',
        publishDate: new Date('2099-01-01T12:00:00Z'),
        integration: { providerIdentifier: 'x' },
      };
      jest
        .spyOn(service, 'getPostsRecursively')
        .mockResolvedValue([root] as any);
      postRepository.getPostById.mockResolvedValue(root);
      mockDateWrite({
        ...root,
        publishDate: new Date('2099-03-02T13:00:00Z'),
      });
      await expect(
        service.updatePostDate(
          'org',
          'p',
          '2099-03-02T08:00:00',
          'America/New_York',
          ['a']
        )
      ).resolves.toMatchObject({ publishDate: '2099-03-02T13:00:00' });
      expect(postRepository.changeDate).toHaveBeenCalledWith(
        'org',
        'p',
        '2099-03-02T13:00:00.000Z',
        root,
        'update',
        ['a'],
        state === 'QUEUE' ? expect.any(Function) : undefined
      );
      expect(rawWorkflowStart).toHaveBeenCalledTimes(state === 'QUEUE' ? 1 : 0);
    }
  );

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

  it('stops only the listed runs when moving to draft without a replacement', async () => {
    rawWorkflowList.mockReturnValueOnce([
      { workflowId: 'post_post-44', runId: 'old-main' },
      { workflowId: 'post_post-44_repeat', runId: 'old-repeat' },
    ]);
    const terminate = jest.fn();
    getWorkflowHandle.mockResolvedValue({
      describe: () => ({ status: { name: 'RUNNING' } }),
      terminate,
    });
    await expect(
      service.startWorkflow('tiktok', 'post-44', 'org-1', 'DRAFT')
    ).resolves.toBeUndefined();

    expect(rawWorkflowStart).not.toHaveBeenCalled();
    expect(getWorkflowHandle.mock.calls).toEqual([
      ['post_post-44', 'old-main'],
      ['post_post-44_repeat', 'old-repeat'],
    ]);
    expect(terminate).toHaveBeenCalledTimes(2);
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
    mockDateWrite({ id: 'post-1' });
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
    expect(withDeadline).toHaveBeenCalledTimes(1);
  });

  describe('lazy release resolution', () => {
    const post = {
      id: 'post',
      integrationId: 'channel',
      integration: { id: 'channel', providerIdentifier: 'example' },
      state: 'PUBLISHED',
      releaseId: 'missing',
      releaseURL: 'https://example.com/inbox#upload-1',
      publishedAt: new Date(1234),
    };
    const resolved = {
      postId: 'final',
      releaseURL: 'https://example.com/final',
    };
    const postAnalytics = jest.fn().mockResolvedValue([]);
    const updateRelease = postRepository.updatePublishedReleaseIfMatching;

    beforeEach(() => {
      integrationManager.getSocialIntegration.mockReturnValue({
        resolveReleaseId: jest.fn().mockResolvedValue(resolved),
        postAnalytics,
      });
    });

    it('only reports the resolved link after a matching publication was updated', async () => {
      postRepository.getPostById.mockResolvedValueOnce(post);
      updateRelease.mockResolvedValueOnce(true);
      await expect(service.getReleaseURL('org', 'post')).resolves.toEqual({
        releaseURL: resolved.releaseURL,
        pending: false,
        unavailable: false,
      });
      expect(updateRelease).toHaveBeenCalledWith(
        'post',
        'missing',
        resolved.postId,
        resolved.releaseURL,
        {
          organizationId: 'org',
          integrationId: 'channel',
          releaseURL: post.releaseURL,
          publishedAt: post.publishedAt,
        }
      );
      expect(postRepository.updateResolvedRelease).not.toHaveBeenCalled();
    });

    it('asks the calendar to retry instead of opening a superseded inbox item', async () => {
      postRepository.getPostById.mockResolvedValueOnce(post);
      updateRelease.mockResolvedValueOnce(false);
      await expect(service.getReleaseURL('org', 'post')).resolves.toMatchObject(
        {
          releaseURL: '',
          pending: true,
        }
      );
      expect(postRepository.updateResolvedRelease).not.toHaveBeenCalled();
    });

    it('neither fetches nor caches analytics for a stale provider result', async () => {
      postRepository.getPostById.mockResolvedValueOnce({
        ...post,
        releaseId: 'pending-upload',
      });
      updateRelease.mockResolvedValueOnce(false);
      await expect(
        service.checkPostAnalytics('org', 'post', 30, false, ['channel'])
      ).resolves.toEqual([]);
      expect(postAnalytics).not.toHaveBeenCalled();
      expect(ioRedis.set).not.toHaveBeenCalled();
    });

    it('keeps the PublishedWithError write independent of lazy resolution', async () => {
      await service.updateResolvedRelease('post', 'org', 'final', 'url');
      expect(postRepository.updateResolvedRelease).toHaveBeenCalledWith(
        'post',
        'org',
        'final',
        'url'
      );
      expect(updateRelease).not.toHaveBeenCalled();
    });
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

    // Disconnect (e.g. Meta checkpoint subcode 459) also disconnects directly
    // instead of being swallowed.
    integrationService.disconnectChannel.mockClear();
    const { Disconnect } = await import(
      '@gitroom/nestjs-libraries/integrations/social.abstract'
    );
    postAnalytics.mockRejectedValueOnce(
      new Disconnect('instagram', '{}', '{}' as any, 'Checkpoint required')
    );
    await expect(
      service.checkPostAnalytics('org-1', 'post-1', 30, false, ['int-1'])
    ).resolves.toEqual([]);
    expect(integrationService.disconnectChannel).toHaveBeenCalledWith(
      'org-1',
      postRecord.integration,
      'Checkpoint required'
    );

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
      30,
      expect.objectContaining({ token: 'token-B' })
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
        30,
        expect.objectContaining({ id: 'int-1' })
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
      .mockResolvedValueOnce([
        { id: 'yt-vid', url: 'https://youtu.be/yt-vid' },
      ]);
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

describe('PostsRepository integration scope', () => {
  const model = {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    upsert: jest.fn(),
    count: jest.fn(),
    updateMany: jest.fn(),
  };
  const repo = new PostsRepository(
    { model: { post: model } } as any,
    {} as any,
    {} as any,
    {} as any,
    { model: { tagsPosts: { deleteMany: jest.fn() } } } as any,
    {} as any,
    {} as any
  );

  beforeEach(() => {
    jest.clearAllMocks();
    model.findMany.mockResolvedValue([]);
    model.count.mockResolvedValue(0);
  });

  it('intersects provider, customer and channel restrictions on both calendar queries', async () => {
    await repo.getPosts(
      'org',
      {
        startDate: '2027-01-01',
        endDate: '2027-01-08',
        customer: 'customer',
      } as any,
      ['channel'],
      true,
      ['example']
    );
    expect(model.findMany).toHaveBeenCalledTimes(2);
    for (const [query] of model.findMany.mock.calls) {
      expect(query.where.integration).toMatchObject({
        organizationId: 'org',
        deletedAt: null,
        customerId: 'customer',
        id: { in: ['channel'] },
        providerIdentifier: { in: ['example'] },
      });
      expect(query.select.image).toBe(true);
    }
  });

  it('uses the same restricted filter for list rows and the total, even with client-supplied integrations', async () => {
    await repo.getPostsList(
      'org',
      { customer: 'customer', integrations: ['channel', 'other'] } as any,
      ['channel']
    );
    const where = model.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      integrationId: { in: ['channel'] },
      integration: {
        organizationId: 'org',
        customerId: 'customer',
        id: { in: ['channel', 'other'] },
      },
    });
    expect(model.count).toHaveBeenCalledWith({ where });
  });

  it('checks existing post IDs across organizations and scoped groups before updating', async () => {
    await repo.countPostsOutsideScope('org', ['post'], 'group', ['channel']);
    expect(model.count).toHaveBeenCalledWith({
      where: {
        OR: [
          { organizationId: { not: 'org' }, id: { in: ['post'] } },
          {
            organizationId: 'org',
            integrationId: { notIn: ['channel'] },
            OR: [{ id: { in: ['post'] } }, { group: 'group', deletedAt: null }],
          },
        ],
      },
    });
  });

  it('requires the same schedule and last edit when moving a queued post', async () => {
    const previous = {
      state: 'QUEUE' as const,
      publishDate: new Date('2099-02-01T12:30:00Z'),
      updatedAt: new Date('2099-01-01T09:15:00Z'),
    };
    await repo.changeDate(
      'org',
      'p',
      '2099-03-02T13:00:00Z',
      previous,
      'update',
      ['channel']
    );
    expect(model.update.mock.calls[0][0]).toEqual({
      where: {
        id: 'p',
        organizationId: 'org',
        deletedAt: null,
        ...previous,
        integrationId: { in: ['channel'] },
      },
      data: { publishDate: new Date('2099-03-02T13:00:00Z') },
    });
  });

  it('looks up the exact internal post without falling back to another release ID', async () => {
    await repo.getPostByForWebhookId('post', 'channel', 'org', 'internal');
    expect(model.findMany).toHaveBeenCalledTimes(1);
    const direct = model.findMany.mock.calls[0][0];
    expect(direct.where).toEqual({
      id: 'post',
      integrationId: 'channel',
      organizationId: 'org',
      state: 'PUBLISHED',
      deletedAt: null,
      parentPostId: null,
    });
    expect(direct.select).not.toHaveProperty('note');
    expect(direct.select.integration.select).not.toHaveProperty('token');
  });

  it('ignores a non-string platform ID before looking up a webhook post', async () => {
    await expect(
      repo.getPostByForWebhookId({} as any, 'channel', 'org', 'release')
    ).resolves.toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
  });

  it('skips a delayed legacy placeholder even if a different upload is the last match', async () => {
    model.findMany.mockResolvedValue([{ id: 'other' }]);
    await expect(
      repo.getPostByForWebhookId('missing', 'channel', 'org', 'release')
    ).resolves.toEqual([]);
    expect(model.findMany).not.toHaveBeenCalled();
  });

  it('only resolves a legacy release ID when exactly one publication matches', async () => {
    model.findMany
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
      .mockResolvedValueOnce([{ id: 'c' }]);
    await expect(
      repo.getPostByForWebhookId('duplicate', 'channel', 'org', 'release')
    ).resolves.toEqual([]);
    expect(model.findMany.mock.calls[0][0]).toMatchObject({
      where: {
        releaseId: 'duplicate',
        integrationId: 'channel',
        organizationId: 'org',
        state: 'PUBLISHED',
      },
      take: 2,
    });
    await expect(
      repo.getPostByForWebhookId('unique', 'channel', 'org', 'release')
    ).resolves.toEqual([{ id: 'c' }]);
  });

  it.each(['update', 'schedule'] as const)(
    'only writes an existing post date when the %s save rearms its workflow',
    async (type) => {
      model.upsert.mockResolvedValueOnce({ id: 'post' });
      const date = '2099-05-03T01:02:03.456Z';
      await repo.createOrUpdatePost(
        type,
        'org',
        date,
        {
          integration: { id: 'channel' },
          value: [{ id: 'post', content: 'edit', image: [] }],
        } as any,
        [],
        'API'
      );
      const { create, update } = model.upsert.mock.calls[0][0];
      expect(create.publishDate).toEqual(new Date(date));
      expect(update.content).toBe('edit');
      if (type === 'update') {
        expect(update).not.toHaveProperty('publishDate');
        expect(update).not.toHaveProperty('state');
      } else {
        expect(update.publishDate).toEqual(new Date(date));
        expect(update.state).toBe('QUEUE');
      }
    }
  );

  it('matches the original inbox URL even when another upload has the same missing ID', async () => {
    model.updateMany.mockResolvedValueOnce({ count: 0 });
    const original = {
      organizationId: 'org',
      integrationId: 'channel',
      releaseURL: 'https://example.com/inbox#upload-1',
      publishedAt: new Date(1234),
    };
    await expect(
      repo.updatePublishedReleaseIfMatching(
        'post',
        'missing',
        'final',
        'https://example.com/final',
        original
      )
    ).resolves.toBe(false);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: {
        ...original,
        id: 'post',
        releaseId: 'missing',
        state: 'PUBLISHED',
        deletedAt: null,
      },
      data: { releaseId: 'final', releaseURL: 'https://example.com/final' },
    });
  });

  it('aborts the date transaction when starting the new timer fails', async () => {
    const update = jest.fn().mockResolvedValue({ id: 'p' });
    const transaction = jest.fn(async (run) => run({ post: { update } }));
    const posts = new PostsRepository(
      { model: { $transaction: transaction } } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const start = jest.fn().mockRejectedValue(new Error('cannot start'));
    await expect(
      posts.changeDate(
        'org',
        'p',
        '2099-04-01T12:00:00Z',
        { state: 'QUEUE', publishDate: new Date(0), updatedAt: new Date(1) },
        'update',
        ['channel'],
        start
      )
    ).rejects.toThrow('cannot start');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(
      start.mock.invocationCallOrder[0]
    );
    await expect(transaction.mock.results[0].value).rejects.toThrow(
      'cannot start'
    );
  });
});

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
      { model: { errors: errorsModel } } as any,
      {} as any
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
        releaseURL: 'https://www.tiktok.com/@creator/video/7482910384756192519',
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
