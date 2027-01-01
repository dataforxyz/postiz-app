// Exercise the actual execute callbacks with Mastra's (inputData, context)
// arguments. No provider, media processor or database is contacted.
jest.mock('@mastra/core/tools', () => ({
  createTool: (tool: unknown) => tool,
}));
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}), clippingEnabled: () => true },
}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
  socialIntegrationList: [{ identifier: 'test', lookup: jest.fn() }],
}));
jest.mock('@gitroom/nestjs-libraries/integrations/social.abstract', () => ({
  RefreshToken: class extends Error {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({
    RefreshIntegrationService: class {},
  })
);
jest.mock('@gitroom/nestjs-libraries/videos/video.manager', () => ({
  VideoManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/posts/posts.service',
  () => ({
    PostsService: class {},
  })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({
    IntegrationService: class {},
  })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/media/media.service',
  () => ({
    MediaService: class {},
  })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/clipping/clipping.service',
  () => ({
    ClippingService: class {},
  })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({
    SubscriptionService: class {},
  })
);

import { McpContext, runWithContext } from '../async.storage';
import { socialIntegrationList } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { toolList } from './tool.list';

const platform = { name: 'Test', identifier: 'test', providers: ['test'] };
const channel = { id: 'a', name: 'A', providerIdentifier: 'test' };
const other = { id: 'b', name: 'B', providerIdentifier: 'other' };
const org = { id: 'org' } as McpContext['auth'];
const request: McpContext = {
  requestId: 'request',
  auth: org,
  role: 'SUPERADMIN',
  tokenScopes: { permissions: ['read', 'write'], integrationIds: ['a'] },
};
const context = {
  // Neither the SDK's authInfo nor an agent-supplied value can replace the
  // organization that owns the authenticated token.
  mcp: { extra: { authInfo: { id: 'different-org' } } },
  requestContext: new Map([['organization', '{"id":"different-org"}']]),
};

const services = {
  getAllVideos: () => [],
  getLinkableSocialsIntegrations: () => ['test', 'other'],
  getAllTools: () => ({ test: [{ methodName: 'lookup' }] }),
  getPlatformTools: () => [
    {
      name: 'findTags',
      methodName: 'lookup',
      title: 'Find tags',
      description: 'Find tags',
      providers: ['test'],
      dataSchema: [],
    },
  ],
  getIntegrationsList: jest.fn(),
  getIntegrationById: jest.fn(),
  pageNeverSelected: jest.fn().mockReturnValue(false),
  reconnectSuggested: () => false,
  createConnectLink: jest.fn(),
  checkAnalytics: jest.fn(),
  getPostsPage: jest.fn(),
  getPostById: jest.fn(),
  getPostTimeline: jest.fn(),
  checkPostAnalytics: jest.fn(),
  validatePosts: jest.fn(),
  createPost: jest.fn(),
  deletePost: jest.fn(),
  isPostOfProviders: jest.fn(),
  updatePostDate: jest.fn(),
  updatePostSettings: jest.fn(),
  updatePostAttachments: jest.fn(),
  uploadFromUrl: jest.fn(),
};

// All injected dependencies are local stubs. Build the permission matrix from
// the registry so a newly added tool must also make an explicit choice.
const tools = Object.fromEntries(
  toolList.map((Tool) => {
    const instance = new (Tool as any)(services, services, services);
    return [instance.name, instance];
  })
);
const execute = (tool: any, input: unknown, auth: McpContext = request) =>
  runWithContext(auth, () => tool.execute(input, context));

const writes = new Set([
  'integrationConnectTool',
  'integrationSchedulePostTool',
  'deletePostTool',
  'postDateTool',
  'postSettingsTool',
  'postAttachmentsTool',
  'generateImageTool',
  'generateVideoTool',
  'clippingTool',
  'clippingWidgetTicketTool',
  'uploadFromUrlTool',
  'uploadWidgetTool',
  'uploadWidgetTicketTool',
]);

describe('MCP tool scopes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(Object.keys(tools))(
    'requires the matching permission for %s',
    async (name) => {
      const write = writes.has(name);
      await expect(
        execute(
          tools[name].run(),
          {},
          {
            ...request,
            tokenScopes: {
              permissions: [write ? 'read' : 'write'],
              integrationIds: null,
            },
          }
        )
      ).rejects.toThrow(
        `Token does not have ${write ? 'write' : 'read'} permission`
      );
    }
  );

  it.each([
    'groupList',
    'mediaListTool',
    'mediaStatusTool',
    'integrationConnectTool',
    'generateImageTool',
    'generateVideoTool',
    'videoStatusTool',
    'clippingTool',
    'clippingStatusTool',
    'clippingWidgetTicketTool',
  ])('requires organization-wide access for %s', async (name) => {
    await expect(execute(tools[name].run(), {})).rejects.toThrow(
      'organization-wide'
    );
  });

  it('does not accept a tool-supplied organization without an authenticated MCP request', async () => {
    await expect(
      tools.integrationList.run().execute({}, context)
    ).rejects.toThrow('Organization not found');
    expect(services.getIntegrationsList).not.toHaveBeenCalled();
  });

  it('keeps the null scope of unrestricted tokens distinct from an empty intersection', async () => {
    const list = tools.integrationList.run();
    const read: McpContext = {
      ...request,
      tokenScopes: { permissions: ['read'], integrationIds: [] },
    };
    await expect(execute(list, {}, read)).rejects.toThrow(
      'no allowed integrations'
    );
    expect(services.getIntegrationsList).not.toHaveBeenCalled();
    services.getIntegrationsList.mockResolvedValue([channel]);
    await execute(
      list,
      {},
      {
        ...read,
        tokenScopes: { permissions: ['read'], integrationIds: null },
      }
    );
    expect(services.getIntegrationsList).toHaveBeenCalledWith(
      org.id,
      undefined
    );
  });

  it('allows the in-app agent to use its authenticated organization and role', async () => {
    const requestContext = new Map([
      [
        'organization',
        JSON.stringify({ id: 'app', users: [{ role: 'ADMIN' }] }),
      ],
    ]);
    services.createConnectLink.mockResolvedValue({
      url: 'https://example.test/connect',
    });
    await tools.integrationConnectTool
      .run()
      .execute({ platform: 'test' }, { requestContext });
    expect(services.createConnectLink).toHaveBeenCalledWith(
      'app',
      'test',
      undefined,
      undefined
    );
  });

  it('requires admin rights and a matching platform for connect links', async () => {
    const connect = tools.integrationConnectTool.run(platform);
    const admin = { ...request, role: 'ADMIN' as const, tokenScopes: null };
    await expect(
      execute(connect, { platform: 'test' }, { ...admin, role: 'USER' })
    ).rejects.toThrow('administrator');
    await expect(
      execute(connect, { platform: 'other' }, admin)
    ).resolves.toMatchObject({ output: { errors: 'Integration not allowed' } });
    expect(services.createConnectLink).not.toHaveBeenCalled();
    await execute(connect, { platform: 'test' }, admin);
    expect(services.createConnectLink).toHaveBeenCalledWith(
      org.id,
      'test',
      undefined,
      undefined
    );
  });

  it('applies channel, platform and group filters together for integration listings', async () => {
    services.getIntegrationsList.mockResolvedValue([
      { ...channel, customer: { id: 'group' } },
      { ...other, customer: { id: 'group' } },
      { ...channel, id: 'c', customer: { id: 'different' } },
    ]);
    const result = await execute(
      tools.integrationList.run(platform),
      { group: 'group' },
      {
        ...request,
        tokenScopes: { permissions: ['read'], integrationIds: ['a', 'b', 'c'] },
      }
    );
    expect(services.getIntegrationsList).toHaveBeenCalledWith(org.id, [
      'a',
      'b',
      'c',
    ]);
    expect(result.output).toMatchObject([{ id: 'a', platform: 'test' }]);
  });

  it('scopes the page query before totals, pagination and attachments', async () => {
    const input = {
      startDate: '2027-01-01',
      endDate: '2027-01-08',
      customer: 'group',
      includeAttachments: true,
      page: 1,
    };
    const attachments = [{ path: 'file.png', alt: 'alt text' }];
    const releaseURL = 'https://example.test/published';
    services.getPostsPage.mockResolvedValue({
      posts: [
        {
          id: 'post',
          integration: channel,
          settings: '{}',
          attachments,
          releaseURL,
        },
      ],
      page: 1,
      total: 51,
      limit: 50,
      hasMore: false,
    });
    const result = await execute(tools.postsListTool.run(platform), input);
    expect(services.getPostsPage).toHaveBeenCalledWith(
      org.id,
      input,
      50,
      ['test'],
      ['a']
    );
    expect(result.output).toMatchObject({
      posts: [{ id: 'post', integrationId: 'a', attachments, releaseURL }],
      total: 51,
      hasMore: false,
      page: 1,
    });
  });

  it('stops an incomplete channel before invoking an MCP provider tool', async () => {
    const lookup = tools.triggerTool.platformTools(platform).findTags;
    services.getIntegrationById.mockResolvedValueOnce(channel);
    services.pageNeverSelected.mockReturnValueOnce(true);
    await expect(execute(lookup, { integrationId: 'a' })).rejects.toThrow(
      'connection of this channel was not finished'
    );
    expect((socialIntegrationList[0] as any).lookup).not.toHaveBeenCalled();
  });

  it('rejects an entire mixed scheduling batch before any writes', async () => {
    const schedule = tools.integrationSchedulePostTool.run(platform);
    const post = {
      integrationId: 'a',
      settings: [],
      postsAndComments: [],
      type: 'draft',
    };
    await expect(
      execute(schedule, { socialPost: [post, { ...post, integrationId: 'b' }] })
    ).resolves.toMatchObject({ output: { errors: 'Integration not found' } });
    expect(services.getIntegrationById).not.toHaveBeenCalled();
    expect(services.createPost).not.toHaveBeenCalled();
  });

  it('uses the channel provider and forwards the same scope to scheduling', async () => {
    services.getIntegrationById.mockResolvedValue(channel);
    services.validatePosts.mockResolvedValue([{ valid: true, errors: true }]);
    services.createPost.mockResolvedValue([
      { postId: 'post', integration: 'a' },
    ]);
    const post = {
      integrationId: 'a',
      date: '2027-01-02',
      type: 'schedule',
      settings: [{ key: '__type', value: 'other' }],
      postsAndComments: [{ content: 'hello', attachments: [] }],
    };
    const output = await execute(
      tools.integrationSchedulePostTool.run(platform),
      { socialPost: [post] }
    );
    expect(services.getIntegrationById).toHaveBeenCalledWith(org.id, 'a', [
      'a',
    ]);
    expect(services.createPost).toHaveBeenCalledWith(
      org.id,
      expect.objectContaining({
        posts: [expect.objectContaining({ settings: { __type: 'test' } })],
      }),
      'MCP',
      ['a']
    );
    expect(output.output).toMatchObject([{ postId: 'post', platform: 'test' }]);
  });

  it.each([
    ['postDateTool', 'updatePostDate', { date: '2027-01-02', timezone: 'UTC' }],
    ['postAttachmentsTool', 'updatePostAttachments', { attachments: [] }],
    ['postSettingsTool', 'updatePostSettings', { settings: [] }],
  ] as const)(
    'limits %s both before and during the write',
    async (name, method, input) => {
      const tool = tools[name].run(platform);
      services.isPostOfProviders
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      await execute(tool, { id: 'post', ...input });
      expect(services.isPostOfProviders).toHaveBeenCalledWith(
        org.id,
        'post',
        ['test'],
        ['a']
      );
      expect(services[method]).not.toHaveBeenCalled();
      await execute(tool, { id: 'post', ...input });
      expect(services[method]).toHaveBeenCalledWith(
        org.id,
        'post',
        expect.anything(),
        expect.anything(),
        ['a']
      );
    }
  );

  it('checks deletion scope on the post and its whole group', async () => {
    const remove = tools.deletePostTool.run(platform);
    const post = { id: 'post', group: 'thread', integration: channel };
    services.getPostTimeline
      .mockResolvedValueOnce({ ...post, integration: other })
      .mockResolvedValueOnce(post);
    await execute(remove, { id: post.id });
    expect(services.deletePost).not.toHaveBeenCalled();
    await execute(remove, { id: post.id });
    expect(services.getPostTimeline).toHaveBeenCalledWith(post.id, org.id, [
      'a',
    ]);
    expect(services.deletePost).toHaveBeenCalledWith(org.id, post.group, ['a']);
  });

  it('checks the post and channel before provider analytics', async () => {
    const analytics = tools.postAnalyticsTool.run(platform);
    const post = { id: 'post', integrationId: 'a', integration: channel };
    services.getPostById
      .mockResolvedValueOnce({ ...post, integrationId: 'b' })
      .mockResolvedValueOnce(post);
    services.checkPostAnalytics.mockResolvedValue([]);
    await execute(analytics, { id: post.id });
    expect(services.checkPostAnalytics).not.toHaveBeenCalled();
    await execute(analytics, { id: post.id });
    expect(services.getPostById).toHaveBeenCalledWith(post.id, org.id, ['a']);
    expect(services.checkPostAnalytics).toHaveBeenCalledWith(
      org.id,
      post.id,
      7,
      false,
      ['a']
    );

    const channelAnalytics = tools.integrationAnalyticsTool.run(platform);
    await execute(channelAnalytics, { id: 'b' });
    expect(services.checkAnalytics).not.toHaveBeenCalled();
    services.getIntegrationById.mockResolvedValue(channel);
    await execute(channelAnalytics, { id: 'a' });
    expect(services.checkAnalytics).toHaveBeenCalledWith(org, 'a', '7', false, [
      'a',
    ]);
  });

  it('limits both forms of provider lookup and keeps the new platform tools read-only for callers', async () => {
    const perPlatform = tools.triggerTool.platformTools(platform).findTags;
    const input = { integrationId: 'b', methodName: 'lookup', dataSchema: [] };
    await expect(execute(tools.triggerTool.run(), input)).rejects.toThrow(
      'Integration not found'
    );
    await expect(execute(perPlatform, input)).rejects.toThrow(
      'Integration not found'
    );
    expect(services.getIntegrationById).not.toHaveBeenCalled();
    await expect(
      execute(
        perPlatform,
        { integrationId: 'a' },
        {
          ...request,
          tokenScopes: { permissions: ['write'], integrationIds: ['a'] },
        }
      )
    ).rejects.toThrow('read permission');
    services.getIntegrationById
      .mockResolvedValueOnce(other)
      .mockResolvedValueOnce(channel);
    await expect(execute(perPlatform, { integrationId: 'a' })).rejects.toThrow(
      'Integration not found'
    );
    await execute(perPlatform, { integrationId: 'a' });
    expect(services.getIntegrationById).toHaveBeenCalledWith(org.id, 'a', [
      'a',
    ]);
    expect((socialIntegrationList[0] as any).lookup).toHaveBeenCalledTimes(1);
  });

  it('retains write-only uploads without granting access to the media library', async () => {
    const tokenScopes = {
      permissions: ['write' as const],
      integrationIds: ['a'],
    };
    await execute(
      tools.uploadFromUrlTool.run(),
      { url: 'https://example.test/image.jpg' },
      {
        ...request,
        tokenScopes,
      }
    );
    expect(services.uploadFromUrl).toHaveBeenCalledWith(
      org.id,
      'https://example.test/image.jpg',
      undefined
    );
  });
});
