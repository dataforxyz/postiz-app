import 'reflect-metadata';

import { google } from 'googleapis';
import {
  RefreshedWithoutProfile,
  RefreshTokenRejected,
} from './token.refresh.errors';
import { GmbProvider } from './social/gmb.provider';
import { InstagramStandaloneProvider } from './social/instagram.standalone.provider';
import { LinkedinPageProvider } from './social/linkedin.page.provider';
import { PinterestProvider } from './social/pinterest.provider';
import { ThreadsProvider } from './social/threads.provider';
import { TiktokProvider } from './social/tiktok.provider';
import { YoutubeProvider } from './social/youtube.provider';

jest.mock('@gitroom/helpers/utils/timer', () => ({
  timer: jest.fn().mockResolvedValue(undefined),
}));

const invalidGrant = { error: 'invalid_grant' };
const linkedinInvalid = {
  error: 'invalid_request',
  error_description:
    'The provided authorization grant or refresh token is invalid, expired or revoked',
};
const metaError = (code: number) => ({
  error: { message: 'Meta error', type: 'OAuthException', code },
});

describe('Telling a rejected refresh token from a temporary failure', () => {
  const answer = (status: number, body: unknown) =>
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () =>
        typeof body === 'string'
          ? new Response(body, { status })
          : Response.json(body, { status })
      );
  const failure = (provider: {
    refreshToken(token: string): Promise<unknown>;
  }) =>
    provider.refreshToken('refresh-A').then(
      () => {
        throw new Error('The refresh should have failed');
      },
      (err) => err
    );

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    [new TiktokProvider(), 400, invalidGrant],
    [new TiktokProvider(), 200, invalidGrant],
    [new LinkedinPageProvider(), 400, linkedinInvalid],
    [new PinterestProvider(), 400, { code: 1, message: 'Invalid token' }],
    [new InstagramStandaloneProvider(), 400, metaError(190)],
    [new ThreadsProvider(), 400, metaError(190)],
  ])('$identifier: %#. status %i is a rejection', async (...args) => {
    const [provider, status, body] = args;
    answer(status, body);
    await expect(failure(provider)).resolves.toBeInstanceOf(
      RefreshTokenRejected
    );
  });

  const providers = [
    new TiktokProvider(),
    new LinkedinPageProvider(),
    new PinterestProvider(),
    new InstagramStandaloneProvider(),
    new ThreadsProvider(),
  ];
  const temporary: [number, unknown][] = [
    [429, { error: 'rate_limit_exceeded' }],
    [500, { error: 'server_error' }],
    [503, '<html>Service Unavailable</html>'],
    [200, '<html>Maintenance</html>'],
    [400, metaError(4)],
    [401, { error: 'invalid_client' }],
  ];

  it.each(
    providers.flatMap((provider) =>
      temporary
        // Threads has always read a bare 401 as an expired token.
        .filter(
          ([status]) => provider.identifier !== 'threads' || status !== 401
        )
        .map(([status, body]) => ({ provider, status, body }))
    )
  )(
    '$provider.identifier: status $status is not a rejection',
    async ({ provider, status, body }) => {
      answer(status, body);
      const err = await failure(provider);
      expect(err).not.toBeInstanceOf(RefreshTokenRejected);
    }
  );

  it.each(providers)(
    '$identifier: a network error is not a rejection',
    async (provider) => {
      jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new TypeError('fetch failed'));
      await expect(failure(provider)).resolves.toBeInstanceOf(TypeError);
    }
  );

  it.each([new YoutubeProvider(), new GmbProvider()])(
    '$identifier: only an answer from Google about the token is a rejection',
    async (provider) => {
      const refresh = jest.spyOn(
        google.auth.OAuth2.prototype,
        'refreshAccessToken'
      ) as jest.SpyInstance;
      const fail = (status?: number, data?: unknown) => {
        refresh.mockRejectedValueOnce(
          Object.assign(
            new Error('failed'),
            status && { response: { status, data } }
          )
        );
        return failure(provider);
      };

      await expect(fail(400, invalidGrant)).resolves.toBeInstanceOf(
        RefreshTokenRejected
      );
      for (const temporaryFailure of [
        await fail(),
        await fail(503, 'Service Unavailable'),
        await fail(400, '<html>Bad Request</html>'),
        await fail(429, { error: 'rate_limit_exceeded' }),
        await fail(401, { error: 'invalid_client' }),
      ]) {
        expect(temporaryFailure).not.toBeInstanceOf(RefreshTokenRejected);
      }
    }
  );

  it('keeps the new TikTok tokens when loading the profile fails', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ access_token: 'token-B', refresh_token: 'refresh-B' })
      )
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));

    const err = await failure(new TiktokProvider());
    expect(err).toBeInstanceOf(RefreshedWithoutProfile);
    expect(err.tokens).toMatchObject({
      accessToken: 'token-B',
      refreshToken: 'refresh-B',
      expiresIn: 23 * 3600,
    });
  });
});
