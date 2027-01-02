import 'reflect-metadata';
import type { Integration } from '@prisma/client';
import { FacebookProvider } from './facebook.provider';
import { InstagramProvider } from './instagram.provider';
import { InstagramStandaloneProvider } from './instagram.standalone.provider';

jest.mock('@gitroom/helpers/utils/timer', () => ({ timer: jest.fn() }));

const originalEnv = process.env;

beforeEach(() => {
  process.env = {
    ...originalEnv,
    AUTOMATIONS_VERIFY_TOKEN: '',
    FACEBOOK_APP_ID: 'test-app',
    FACEBOOK_APP_SECRET: 'test-secret',
    FRONTEND_URL: 'https://postiz.example',
  };
  jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('Unexpected request'));
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = originalEnv;
});

function paths(calls: unknown[][]) {
  return calls.map(([input]) => {
    const url = new URL(String(input));
    return url.origin + url.pathname;
  });
}

const graph = 'https://graph.facebook.com/v25.0';

describe.each([
  {
    Provider: FacebookProvider,
    channel: 'facebook',
    scopes: [
      'pages_show_list',
      'business_management',
      'pages_manage_posts',
      'pages_manage_engagement',
      'pages_read_engagement',
      'read_insights',
    ],
  },
  {
    Provider: InstagramProvider,
    channel: 'instagram',
    scopes: [
      'instagram_basic',
      'pages_show_list',
      'pages_read_engagement',
      'business_management',
      'instagram_content_publish',
      'instagram_manage_comments',
      'instagram_manage_insights',
    ],
  },
])('$channel Facebook Login', ({ Provider, channel, scopes }) => {
  it('keeps the dialog, both exchanges and account lookup on v25.0', async () => {
    const provider = new Provider();
    const callback = 'https://postiz.example/integrations/social/' + channel;
    const { url, state } = await provider.generateAuthUrl();
    const login = new URL(url);
    expect(login.origin + login.pathname).toBe(
      'https://www.facebook.com/v25.0/dialog/oauth'
    );
    expect(login.searchParams.get('client_id')).toBe('test-app');
    expect(login.searchParams.get('redirect_uri')).toBe(callback);
    expect(login.searchParams.get('state')).toBe(state);
    expect(login.searchParams.get('scope')?.split(',')).toEqual(scopes);

    const request = jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(Response.json({ access_token: 'short' }))
      .mockResolvedValueOnce(Response.json({ access_token: 'long' }))
      .mockResolvedValueOnce(
        Response.json({
          data: scopes.map((permission) => ({
            permission,
            status: 'granted',
          })),
        })
      )
      .mockResolvedValueOnce(
        Response.json({ id: 'profile', name: 'Reviewer' })
      );

    const auth = await provider.authenticate({
      code: 'test',
      codeVerifier: '',
      refresh: '',
    });
    expect(auth.id).toBe('profile');
    expect(paths(request.mock.calls)).toEqual([
      graph + '/oauth/access_token',
      graph + '/oauth/access_token',
      graph + '/me/permissions',
      graph + '/me',
    ]);
    expect(
      new URL(String(request.mock.calls[0][0])).searchParams.get('redirect_uri')
    ).toBe(callback);
  });

  it('reads account insights via v25.0', async () => {
    const request = jest
      .mocked(global.fetch)
      .mockImplementation(async () => Response.json({ data: [] }));
    await new Provider().analytics('account', 'test', 1);
    expect(paths(request.mock.calls)).toEqual(
      Array(channel === 'facebook' ? 1 : 6).fill(graph + '/account/insights')
    );
  });

  it('discovers directly managed and business Pages with the same version', async () => {
    const request = jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'biz' }] }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    await new Provider().pages('test');
    expect(paths(request.mock.calls)).toEqual([
      graph + '/me/accounts',
      graph + '/me/businesses',
      graph + '/biz/owned_pages',
      graph + '/biz/client_pages',
    ]);
  });
});

describe('Facebook Page videos', () => {
  const media = {
    type: 'video' as const,
    path: 'https://example.org/movie.mp4',
    thumbnail: 'https://example.org/cover.jpg',
  };
  const fields = {
    file_url: media.path,
    title: 'Title',
    description: 'Caption',
    published: true,
  };
  const publish = (provider: FacebookProvider) =>
    provider.postPending(
      'page',
      'a+b&c',
      [
        {
          id: 'local',
          message: fields.description,
          media: [media],
          settings: { title: fields.title },
        },
      ],
      {} as Integration
    );

  let provider: FacebookProvider;
  beforeEach(() => {
    provider = new FacebookProvider();
    jest
      .spyOn(provider as any, 'readOrFetch')
      .mockResolvedValue(Buffer.from('thumbnail'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('sends thumbnail bytes and the video fields in one multipart submission', async () => {
    const request = jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(Response.json({ id: 'video' }));
    await expect(publish(provider)).resolves.toMatchObject([
      {
        postId: 'video',
        releaseURL: 'https://www.facebook.com/reel/video',
        status: 'success',
      },
    ]);
    expect(paths(request.mock.calls)).toEqual([graph + '/page/videos']);
    const [[url, init]] = request.mock.calls;
    expect(new URL(String(url)).searchParams.get('access_token')).toBe('a+b&c');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    const form = init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(await (form.get('thumb') as Blob).text()).toBe('thumbnail');
    for (const [field, value] of Object.entries(fields)) {
      expect(form.get(field)).toBe(String(value));
    }
  });

  it('sends one JSON request if the optional cover cannot be read', async () => {
    jest
      .spyOn(provider as any, 'readOrFetch')
      .mockRejectedValueOnce(new Error('file gone'));
    const request = jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(Response.json({ id: 'video' }));
    await publish(provider);
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual(fields);
  });

  it('retries without the thumbnail only when Meta rejects the image', async () => {
    const request = jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: 'Invalid image file' } },
          { status: 400 }
        )
      )
      .mockResolvedValueOnce(Response.json({ id: 'video' }));
    await publish(provider);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][1]?.body).toBeInstanceOf(FormData);
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual(fields);
  });

  it('preserves token error handling without a thumbnail retry', async () => {
    const request = jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 190, message: 'Invalid image file' } },
          { status: 400 }
        )
      );
    await expect(publish(provider)).rejects.toMatchObject({
      type: 'refresh_token',
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([0, 200, 408, 500])(
    'never resends an unconfirmed video (status %i)',
    async (status) => {
      const request = jest.mocked(global.fetch);
      if (status) {
        request.mockResolvedValueOnce(
          Response.json(
            { error: { message: 'Invalid image file' } },
            { status }
          )
        );
      } else request.mockRejectedValueOnce(new Error('response lost'));
      await expect(publish(provider)).rejects.toMatchObject({
        type: 'bad_body',
        nonRetryable: true,
        details: [{ identifier: 'facebook', unconfirmed: true }],
      });
      expect(request).toHaveBeenCalledTimes(1);
    }
  );
});

describe('Instagram account selection', () => {
  const pageId = '9912345678901234567';
  const id = '17841234567890123';

  it('logs error codes only when the picker has no accounts', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = { code: 190, error_subcode: 463, message: 'private detail' };
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(Response.json({ error }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    await expect(new InstagramProvider().pages('test')).resolves.toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"code":190'));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private detail');
  });

  function mockManagedAccount(page: Record<string, unknown>) {
    return jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: '123' }] }))
      .mockResolvedValueOnce(
        Response.json({
          data: [{ id: pageId, instagram_business_account: { id } }],
        })
      )
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ name: 'Reviewer' }))
      .mockResolvedValueOnce(Response.json(page));
  }

  it.each([{}, { access_token: ' ' }, { error: { code: 200 } }])(
    'rejects reconnect before fetching the profile without a Page token (%j)',
    async (page) => {
      const request = mockManagedAccount(page);
      await expect(
        new InstagramProvider().reConnect('user', id, 'new-token')
      ).rejects.toThrow(/no permission/);
      expect(paths(request.mock.calls)).toEqual([
        graph + '/me/accounts',
        graph + '/me/businesses',
        graph + '/123/owned_pages',
        graph + '/123/client_pages',
        graph + '/' + id,
        graph + '/' + pageId,
      ]);
    }
  );

  it('uses the new Page token on reconnect after a successful lookup', async () => {
    mockManagedAccount({
      access_token: 'new-page-token',
    }).mockResolvedValueOnce(
      Response.json({ id, name: 'Reviewer', username: 'reviewer' })
    );
    await expect(
      new InstagramProvider().reConnect('user', id, 'new-token')
    ).resolves.toMatchObject({
      id,
      accessToken: 'new-page-token___new-token',
      username: 'reviewer',
    });
  });

  it('rejects reconnect when Meta returns another account', async () => {
    mockManagedAccount({ access_token: 'page-token' }).mockResolvedValueOnce(
      Response.json({ id: '123' })
    );
    await expect(
      new InstagramProvider().reConnect('user', id, 'new-token')
    ).rejects.toThrow(/confirm the Instagram account/);
  });

  it.each([
    { pageId: '', id },
    { pageId: 'page/name', id },
    { pageId, id: 'account?fields=name' },
    { pageId, id: '123\n' },
    { pageId: undefined, id },
    { pageId, id: 123 },
    { pageId, id: ['123'] },
  ])('rejects invalid IDs before contacting Meta (%j)', async (data) => {
    const provider = new InstagramProvider();
    await expect(
      provider.fetchPageInformation(
        'test',
        data as { pageId: string; id: string }
      )
    ).rejects.toMatchObject({ status: 400 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('preserves long decimal IDs and encodes the token in both lookups', async () => {
    const request = jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(Response.json({ access_token: 'page-token' }))
      .mockResolvedValueOnce(
        Response.json({
          id,
          name: 'Reviewer',
          profile_picture_url: 'https://example.org/photo',
          username: 'reviewer',
        })
      );
    const token = 'a+b&c=#d';
    const result = await new InstagramProvider().fetchPageInformation(
      token + '___user-token',
      { pageId, id }
    );
    expect(result).toEqual({
      id,
      name: 'Reviewer',
      picture: 'https://example.org/photo',
      username: 'reviewer',
      access_token: 'page-token___' + token,
    });
    expect(paths(request.mock.calls)).toEqual([
      graph + '/' + pageId,
      graph + '/' + id,
    ]);
    expect(
      request.mock.calls.map(([input, options]) => {
        const url = new URL(String(input));
        expect(options?.redirect).toBe('error');
        expect(url.hash).toBe('');
        expect(url.searchParams.getAll('access_token')).toEqual([token]);
        return url.searchParams.get('fields');
      })
    ).toEqual([
      'access_token,name,picture.type(large)',
      'username,name,profile_picture_url',
    ]);
  });
});

it('publishes Facebook feed posts and follow-up comments on v25.0', async () => {
  const provider = new FacebookProvider();
  const request = jest
    .spyOn(provider, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ id: 'item', permalink_url: 'https://example.org/item' })
    )
    .mockResolvedValueOnce(Response.json({ id: 'reply' }));
  const posts = [{ id: 'local', message: 'Hello', settings: {} }];
  await provider.post('page', 'test', posts, {} as Integration);
  await provider.comment(
    'page',
    'item',
    undefined,
    'test',
    posts,
    {} as Integration
  );
  expect(paths(request.mock.calls)).toEqual([
    graph + '/page/feed',
    graph + '/item/comments',
  ]);
});

it.each([
  ['graph.facebook.com', new InstagramProvider()],
  ['graph.instagram.com', new InstagramStandaloneProvider()],
] as const)(
  'keeps the Instagram publishing host %s across all stages',
  async (host, provider) => {
    const request = jest
      .spyOn(InstagramProvider.prototype, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: 'container' }))
      .mockResolvedValueOnce(Response.json({ status_code: 'FINISHED' }))
      .mockResolvedValueOnce(Response.json({ id: 'published' }))
      .mockResolvedValueOnce(
        Response.json({ permalink: 'https://example.org/item' })
      );
    await provider.post(
      'account',
      'test',
      [
        {
          id: 'local',
          message: 'Test image',
          media: [{ type: 'image', path: 'https://example.org/photo.jpg' }],
          settings: { post_type: 'post', collaborators: [] },
        },
      ],
      { internalId: 'account' } as Integration
    );
    const base = 'https://' + host + '/v25.0';
    expect(paths(request.mock.calls)).toEqual([
      base + '/account/media',
      base + '/container',
      base + '/account/media_publish',
      base + '/published',
    ]);
  }
);

it('keeps standalone refresh unversioned and uses v25.0 for the Instagram profile', async () => {
  const request = jest
    .mocked(global.fetch)
    .mockResolvedValueOnce(Response.json({ access_token: 'renewed' }))
    .mockResolvedValueOnce(Response.json({ user_id: 'profile' }));
  await new InstagramStandaloneProvider().refreshToken('test');
  expect(paths(request.mock.calls)).toEqual([
    'https://graph.instagram.com/refresh_access_token',
    'https://graph.instagram.com/v25.0/me',
  ]);
});

it('keeps Page tokens out of the Facebook account picker', async () => {
  jest
    .mocked(global.fetch)
    .mockResolvedValueOnce(
      Response.json({
        data: [
          { id: '1', name: 'Granted', access_token: 'page-token' },
          { id: '2', name: 'Ungranted' },
        ],
      })
    )
    .mockResolvedValueOnce(Response.json({ data: [] }));
  const pages = await new FacebookProvider().pages('test');
  expect(pages).toEqual([
    { id: '1', name: 'Granted' },
    { id: '2', name: 'Ungranted', disabledReason: 'not_granted' },
  ]);
});

it('treats a checkpoint separately from an expired Instagram token', () => {
  const instagram = new InstagramProvider();
  const error = (error_subcode: number) =>
    JSON.stringify({ error: { code: 190, error_subcode } });
  expect(instagram.handleErrors(error(459), 400)?.type).toBe('disconnect');
  expect(instagram.handleErrors(error(463), 400)?.type).toBe('refresh-token');
  expect(
    instagram.handleErrors('Error validating access token', 400)?.type
  ).toBe('refresh-token');
});

it('retains Instagram metrics when optional breakdowns are unavailable', async () => {
  jest
    .mocked(global.fetch)
    .mockResolvedValueOnce(Response.json({ media_product_type: 'FEED' }))
    .mockResolvedValueOnce(
      Response.json({ data: [{ name: 'likes', values: [{ value: 3 }] }] })
    )
    .mockImplementation(async () =>
      Response.json({ error: { code: 100 } }, { status: 400 })
    );
  const insights = await new InstagramProvider().postAnalytics(
    'account',
    'test',
    'media',
    1
  );
  expect(insights).toEqual([
    expect.objectContaining({
      label: 'Likes',
      data: [expect.objectContaining({ total: '3' })],
    }),
  ]);
});

describe('Instagram media URLs', () => {
  const query = '?versionId=4_z1&X-Amz-Expires=900&X-Amz-Signature=a%2Fb';

  it.each([
    ['post', 'photo.png', 1, 'image_url'],
    ['story', 'photo.png', 1, 'image_url'],
    ['post', 'clip.mp4', 1, 'video_url'],
    ['story', 'clip.mp4', 1, 'video_url'],
    ['post', 'clip.mp4', 2, 'video_url'],
  ] as const)(
    'sends the whole presigned URL to Meta (%s %s x%i)',
    async (post_type, file, count, param) => {
      const path = 'https://media.example.org/' + file + query;
      const request = jest
        .spyOn(InstagramProvider.prototype, 'fetch')
        .mockImplementation(async () =>
          Response.json({ id: 'x', status_code: 'FINISHED', permalink: 'p' })
        );
      await new InstagramProvider().post(
        'account',
        'test',
        [
          {
            id: 'local',
            message: 'Hi',
            media: Array.from({ length: count }, () => ({
              type: file.endsWith('mp4') ? 'video' : 'image',
              path,
            })),
            settings: { post_type, collaborators: [] },
          },
        ] as Parameters<InstagramProvider['post']>[2],
        { internalId: 'account' } as Integration
      );
      const sent = request.mock.calls
        .map(([input]) => new URL(String(input)).searchParams)
        .filter((params) => params.has(param));
      expect(sent).toHaveLength(count);
      for (const params of sent) {
        expect(params.get(param)).toBe(path);
        expect(params.has('X-Amz-Signature')).toBe(false);
      }
    }
  );

  it('encodes both video_url and cover_url for a Reel with a presigned thumbnail', async () => {
    const videoPath = 'https://media.example.org/reel.mp4' + query;
    const coverPath = 'https://media.example.org/cover.jpg' + query;
    const request = jest
      .spyOn(InstagramProvider.prototype, 'fetch')
      .mockImplementation(async () =>
        Response.json({ id: 'x', status_code: 'FINISHED', permalink: 'p' })
      );
    await new InstagramProvider().post(
      'account',
      'test',
      [
        {
          id: 'local',
          message: 'Hi',
          media: [
            {
              type: 'video',
              path: videoPath,
              thumbnail: coverPath,
            },
          ],
          settings: { post_type: 'post', collaborators: [] },
        },
      ] as Parameters<InstagramProvider['post']>[2],
      { internalId: 'account' } as Integration
    );
    const sent = request.mock.calls
      .map(([input]) => new URL(String(input)).searchParams)
      .filter((params) => params.has('video_url'));
    expect(sent).toHaveLength(1);
    expect(sent[0].get('video_url')).toBe(videoPath);
    expect(sent[0].get('cover_url')).toBe(coverPath);
    expect(sent[0].has('X-Amz-Signature')).toBe(false);
  });
});
