import 'reflect-metadata';

import type { Integration } from '@prisma/client';
import { google } from 'googleapis';
import {
  PostAnalyticsError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { YoutubeProvider } from './youtube.provider';

const COMMENT_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

const EXPECTED_YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];

const BROAD_YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube',
  COMMENT_SCOPE,
  'https://www.googleapis.com/auth/youtubepartner',
];

const ORIGINAL_ENV = process.env;

function authScopes(url: string) {
  const encodedScopes = new URL(url).searchParams.get('scope');
  return encodedScopes?.split(' ') ?? [];
}

describe('YoutubeProvider OAuth scopes', () => {
  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      FRONTEND_URL: 'https://postiz.example',
      YOUTUBE_CLIENT_ID: 'client-id',
      YOUTUBE_CLIENT_SECRET: 'client-secret',
    };
    delete process.env.ENABLE_YOUTUBE_COMMENTS;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = ORIGINAL_ENV;
  });

  it('matches the selected brand channel against this login on first save and reconnect', async () => {
    const list = jest.fn().mockResolvedValue({
      data: {
        items: [
          { id: 'personal', snippet: { title: 'Personal' } },
          { id: 'brand', snippet: { title: 'Brand' } },
        ],
      },
    });
    jest
      .spyOn(google, 'youtube')
      .mockReturnValue({ channels: { list } } as any);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const provider = new YoutubeProvider();
    await expect(
      provider.fetchPageInformation('access', { id: 'brand' })
    ).resolves.toMatchObject({ id: 'brand', name: 'Brand' });
    await expect(
      provider.reConnect('login', 'brand', 'renewed')
    ).resolves.toMatchObject({ id: 'brand', accessToken: 'renewed' });
    await expect(
      provider.fetchPageInformation('access', { id: 'other' })
    ).rejects.toThrow('Channel not found');
    await expect(
      provider.reConnect('login', 'other', 'renewed')
    ).rejects.toThrow('Channel not found');
    expect(list).toHaveBeenCalledTimes(4);
    for (const [query] of list.mock.calls) {
      expect(query.mine).toBe(true);
      expect(query).not.toHaveProperty('id');
    }
  });

  it('requests only the YouTube scopes needed for channel connection, uploads, and analytics reads', async () => {
    const provider = new YoutubeProvider();

    expect(provider.scopes).toEqual(EXPECTED_YOUTUBE_SCOPES);
    expect(provider.comment).toBeUndefined();
    expect(provider.features).toEqual([]);
    BROAD_YOUTUBE_SCOPES.forEach((scope) => {
      expect(provider.scopes).not.toContain(scope);
    });

    const auth = await provider.generateAuthUrl();
    const scopes = authScopes(auth.url);

    expect(scopes).toEqual(EXPECTED_YOUTUBE_SCOPES);
    BROAD_YOUTUBE_SCOPES.forEach((scope) => {
      expect(scopes).not.toContain(scope);
    });
  });

  it('requests only the additional comment permission when explicitly enabled', async () => {
    process.env.ENABLE_YOUTUBE_COMMENTS = 'true';
    const provider = new YoutubeProvider();
    expect(provider.scopes).toEqual(EXPECTED_YOUTUBE_SCOPES);
    expect(authScopes((await provider.generateAuthUrl()).url)).toEqual([
      ...EXPECTED_YOUTUBE_SCOPES,
      COMMENT_SCOPE,
    ]);
    expect(provider.features).toMatchObject([
      {
        key: 'youtube-comments',
        scopes: [COMMENT_SCOPE],
        pages: ['calendar'],
      },
    ]);
  });

  it('preserves the actual grants when a user declines the optional scope', async () => {
    process.env.ENABLE_YOUTUBE_COMMENTS = 'true';
    jest
      .spyOn(google.auth.OAuth2.prototype as any, 'getToken')
      .mockResolvedValue({
        tokens: { access_token: 'access', expiry_date: Date.now() + 60000 },
      });
    jest.spyOn(google.auth.OAuth2.prototype, 'getTokenInfo').mockResolvedValue({
      aud: 'client-id',
      scopes: EXPECTED_YOUTUBE_SCOPES,
      expiry_date: Date.now() + 60000,
    });
    jest.spyOn(google, 'oauth2').mockReturnValue({
      userinfo: { get: async () => ({ data: { id: 'channel' } }) },
    } as any);
    await expect(
      new YoutubeProvider().authenticate({ code: 'code', codeVerifier: '' })
    ).resolves.toMatchObject({
      id: 'channel',
      scopes: EXPECTED_YOUTUBE_SCOPES,
    });
  });

  describe('opt-in comments', () => {
    const insert = jest.fn();
    const comment = (scopes: string | null = JSON.stringify([COMMENT_SCOPE])) =>
      new YoutubeProvider().comment!(
        'channel',
        'video',
        undefined,
        'access',
        [{ id: 'local', message: 'Hello', settings: {} }],
        { scopes } as Integration
      );

    beforeEach(() => {
      process.env.ENABLE_YOUTUBE_COMMENTS = 'true';
      insert.mockReset();
      jest.spyOn(google, 'youtube').mockReturnValue({
        commentThreads: { insert },
      } as any);
    });

    it('allows only text comments under eligible videos', async () => {
      const provider = new YoutubeProvider();
      const video = [{ path: 'video.mp4' }];
      await expect(provider.checkValidity([video, []])).resolves.toBe(true);
      await expect(provider.checkValidity([video, video])).resolves.toMatch(
        /only contain text/
      );
      await expect(
        provider.checkValidity([video, []], { type: 'private' })
      ).resolves.toMatch(/private/);
      await expect(
        provider.checkValidity([video, []], { selfDeclaredMadeForKids: 'yes' })
      ).resolves.toMatch(/made for kids/);
    });

    it.each([null, 'invalid', JSON.stringify(EXPECTED_YOUTUBE_SCOPES)])(
      'asks for a reconnect before posting without a grant (%s)',
      async (scopes) => {
        await expect(comment(scopes)).rejects.toThrow(/Reconnect/);
        expect(insert).not.toHaveBeenCalled();
      }
    );

    it('inserts once with SDK retries disabled and links to the comment', async () => {
      insert.mockResolvedValueOnce({ data: { id: 'comment' } });
      await expect(comment()).resolves.toEqual([
        {
          id: 'local',
          postId: 'comment',
          status: 'success',
          releaseURL: 'https://www.youtube.com/watch?v=video&lc=comment',
        },
      ]);
      expect(insert).toHaveBeenCalledTimes(1);
      expect(insert).toHaveBeenCalledWith(
        {
          part: ['snippet'],
          requestBody: {
            snippet: {
              videoId: 'video',
              topLevelComment: { snippet: { textOriginal: 'Hello' } },
            },
          },
        },
        { retry: false }
      );
    });

    it.each(['lost response', 'server error', 'missing id'])(
      'stops after one ambiguous submission (%s)',
      async (reason) => {
        if (reason === 'missing id') insert.mockResolvedValueOnce({ data: {} });
        else if (reason === 'server error') {
          insert.mockRejectedValueOnce({ response: { status: 500 } });
        } else insert.mockRejectedValueOnce(new Error('connection closed'));
        await expect(comment()).rejects.toMatchObject({
          type: 'bad_body',
          nonRetryable: true,
          details: [{ identifier: 'youtube', unconfirmed: true }],
        });
        expect(insert).toHaveBeenCalledTimes(1);
      }
    );

    it.each([
      [401, 'refresh_token'],
      [403, 'bad_body'],
    ] as const)(
      'classifies explicit HTTP %i responses',
      async (status, type) => {
        insert.mockRejectedValueOnce({ response: { status } });
        await expect(comment()).rejects.toMatchObject({ type });
        expect(insert).toHaveBeenCalledTimes(1);
      }
    );
  });

  it('falls back to a ranged GET when HEAD is rejected on a presigned video URL', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: new Headers({ 'content-length': '243' }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        status: 206,
        headers: new Headers({
          'content-range': 'bytes 0-0/9876543',
          'content-type': 'video/mp4',
        }),
        body: { cancel },
      } as any);

    await expect(
      (new YoutubeProvider() as any).youtubeMediaSize(
        'https://media.example/video.mp4?X-Amz-Signature=abc'
      )
    ).resolves.toBe(9876543);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('YoutubeProvider postAnalytics', () => {
  const list = jest.fn();
  const query = jest.fn();
  const columnHeaders = [
    'views',
    'estimatedMinutesWatched',
    'averageViewDuration',
    'averageViewPercentage',
  ].map((name) => ({ name }));
  const googleError = (status: number, reason: string) =>
    Object.assign(new Error(reason), {
      response: { status, data: { error: { errors: [{ reason }] } } },
    });
  const load = async () => {
    const metrics = await new YoutubeProvider().postAnalytics(
      'channel-id',
      'access-token',
      'video-1',
      7
    );
    expect(new Set(metrics.map(({ label }) => label)).size).toBe(
      metrics.length
    );
    // The GUI shows averages as percentages, so the duration must not be one.
    expect(metrics.filter((p) => p.average).map((p) => p.label)).toEqual(
      metrics
        .map((p) => p.label)
        .filter((label) => label === 'Average View Percentage')
    );
    return Object.fromEntries(
      metrics.map(({ label, data }) => {
        expect(data).toHaveLength(1);
        return [label, data[0].total];
      })
    );
  };
  const statistics = { Views: '120', Likes: '0', Comments: '3' };

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(google, 'youtube').mockReturnValue({ videos: { list } } as any);
    jest
      .spyOn(google, 'youtubeAnalytics')
      .mockReturnValue({ reports: { query } } as any);
    list.mockReset().mockResolvedValue({
      data: {
        items: [
          {
            statistics: { viewCount: '120', likeCount: '0', commentCount: '3' },
          },
        ],
      },
    });
    query.mockReset();
  });

  afterEach(() => jest.restoreAllMocks());

  it('adds one lifetime point per watch metric for the requested video', async () => {
    query.mockResolvedValue({
      data: { columnHeaders, rows: [[118, 42, 21, 104.37]] },
    });

    await expect(load()).resolves.toEqual({
      ...statistics,
      'Estimated Minutes Watched': '42',
      'Average View Duration': '21',
      'Average View Percentage': '104.37',
    });

    expect(query).toHaveBeenCalledWith(
      {
        ids: 'channel==MINE',
        startDate: '2005-02-14',
        endDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        filters: 'video==video-1',
        metrics:
          'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage',
      },
      { signal: expect.any(AbortSignal), retry: false }
    );
  });

  it.each([
    ['no rows yet', { columnHeaders }],
    ['no processed views yet', { columnHeaders, rows: [[0, 0, 0, 0]] }],
  ])('omits watch metrics when there are %s', async (_name, data) => {
    query.mockResolvedValue({ data });
    await expect(load()).resolves.toEqual(statistics);
  });

  it('omits only the watch metric Google left empty', async () => {
    query.mockResolvedValue({
      data: { columnHeaders, rows: [[118, 0, 21, null]] },
    });
    await expect(load()).resolves.toEqual({
      ...statistics,
      'Estimated Minutes Watched': '0',
      'Average View Duration': '21',
    });
  });

  it.each([401, 403, 500])(
    'keeps the video statistics when the Analytics API fails with %s',
    async (status) => {
      query.mockRejectedValue(googleError(status, 'failed'));
      await expect(load()).resolves.toEqual(statistics);
    }
  );

  it('sends a rejected token to the refresh logic', async () => {
    list.mockRejectedValue(googleError(401, 'authError'));
    await expect(load()).rejects.toBeInstanceOf(RefreshToken);
  });

  it('does not refresh for errors a new token cannot fix', async () => {
    const noChannel = googleError(401, 'youtubeSignupRequired');
    list.mockRejectedValueOnce(noChannel);
    await expect(load()).rejects.toBe(noChannel);

    list.mockRejectedValueOnce(googleError(403, 'insufficientPermissions'));
    const noScope = await load().catch((err) => err);
    expect(noScope).toBeInstanceOf(PostAnalyticsError);
    expect(noScope).toMatchObject({
      status: 'missing_permission',
      missingScopes: ['https://www.googleapis.com/auth/youtube.readonly'],
    });

    const quota = googleError(403, 'quotaExceeded');
    list.mockRejectedValueOnce(quota);
    await expect(load()).rejects.toBe(quota);
  });
});
