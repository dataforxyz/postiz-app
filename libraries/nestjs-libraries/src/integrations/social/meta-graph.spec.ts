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

const graph = 'https://graph.facebook.com/v24.0';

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
  it('keeps the dialog, both exchanges and account lookup on v24.0', async () => {
    const provider = new Provider();
    const callback = 'https://postiz.example/integrations/social/' + channel;
    const { url, state } = await provider.generateAuthUrl();
    const login = new URL(url);
    expect(login.origin + login.pathname).toBe(
      'https://www.facebook.com/v24.0/dialog/oauth'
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

  it('reads account insights via v24.0', async () => {
    const request = jest
      .mocked(global.fetch)
      .mockImplementation(async () => Response.json({ data: [] }));
    await new Provider().analytics('account', 'test', 1);
    expect(paths(request.mock.calls)).toEqual(
      Array(channel === 'facebook' ? 1 : 2).fill(graph + '/account/insights')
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

describe('Instagram account selection', () => {
  const pageId = '9912345678901234567';
  const id = '17841234567890123';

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

it('publishes Facebook feed posts and follow-up comments on v24.0', async () => {
  const provider = new FacebookProvider();
  const request = jest
    .spyOn(provider, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ id: 'item', permalink_url: 'https://example.org/item' })
    )
    .mockResolvedValueOnce(Response.json({ id: 'reply' }));
  const posts = [{ id: 'local', message: 'Hello', settings: {} }];
  await provider.post('page', 'test', posts);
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
      {} as Integration
    );
    const base = 'https://' + host + '/v24.0';
    expect(paths(request.mock.calls)).toEqual([
      base + '/account/media',
      base + '/container',
      base + '/account/media_publish',
      base + '/published',
    ]);
  }
);

it('keeps standalone refresh unversioned and uses v24.0 for the Instagram profile', async () => {
  const request = jest
    .mocked(global.fetch)
    .mockResolvedValueOnce(Response.json({ access_token: 'renewed' }))
    .mockResolvedValueOnce(Response.json({ user_id: 'profile' }));
  await new InstagramStandaloneProvider().refreshToken('test');
  expect(paths(request.mock.calls)).toEqual([
    'https://graph.instagram.com/refresh_access_token',
    'https://graph.instagram.com/v24.0/me',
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
        {} as Integration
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
});
