import 'reflect-metadata';

import { google } from 'googleapis';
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
