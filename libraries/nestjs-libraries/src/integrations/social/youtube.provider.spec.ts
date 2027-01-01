import 'reflect-metadata';

import { google } from 'googleapis';
import {
  PostAnalyticsError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { YoutubeProvider } from './youtube.provider';

const EXPECTED_YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];

const BROAD_YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/youtube.force-ssl',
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
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  it('requests only the YouTube scopes needed for channel connection, uploads, and analytics reads', async () => {
    const provider = new YoutubeProvider();

    expect(provider.scopes).toEqual(EXPECTED_YOUTUBE_SCOPES);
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
      { timeout: 10000, retry: false }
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
    await expect(load()).rejects.toEqual(
      new PostAnalyticsError('missing_permission', [
        'https://www.googleapis.com/auth/youtube.readonly',
      ])
    );
    list.mockRejectedValueOnce(googleError(403, 'insufficientPermissions'));
    await expect(load()).rejects.toBeInstanceOf(PostAnalyticsError);

    const quota = googleError(403, 'quotaExceeded');
    list.mockRejectedValueOnce(quota);
    await expect(load()).rejects.toBe(quota);
  });
});
