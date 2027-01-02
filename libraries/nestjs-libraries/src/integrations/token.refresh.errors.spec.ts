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
const metaError = (code: number, extra = {}) => ({
  error: { message: 'Meta error', type: 'OAuthException', code, ...extra },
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
    { provider: new TiktokProvider(), status: 400, body: invalidGrant },
    { provider: new TiktokProvider(), status: 200, body: invalidGrant },
    {
      provider: new LinkedinPageProvider(),
      status: 400,
      body: linkedinInvalid,
    },
    {
      provider: new PinterestProvider(),
      status: 400,
      body: { code: 1, message: 'Your refresh token has expired' },
    },
    {
      provider: new PinterestProvider(),
      status: 400,
      body: { code: 1, message: 'Invalid refresh token' },
    },
    {
      provider: new InstagramStandaloneProvider(),
      status: 400,
      body: metaError(190),
    },
    { provider: new ThreadsProvider(), status: 400, body: metaError(190) },
  ])(
    '$provider.identifier: status $status is a rejection',
    async ({ provider, status, body }) => {
      answer(status, body);
      await expect(failure(provider)).resolves.toBeInstanceOf(
        RefreshTokenRejected
      );
    }
  );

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
    [503, { error: 'invalid_grant' }],
    [429, metaError(190)],
    [503, metaError(190)],
    [400, metaError(190, { is_transient: true })],
    [400, metaError(4)],
    [401, metaError(2)],
    [401, { error: 'invalid_client' }],
    [400, { error: 'internal_failure' }],
    [
      400,
      {
        error: 'invalid_client',
        error_description: 'Invalid client credentials for refresh_token grant',
      },
    ],
    [
      400,
      {
        error: 'invalid_request',
        error_description: 'A required parameter "client_id" is missing',
      },
    ],
    [400, { code: 1, message: 'Invalid redirect_uri' }],
    [400, {}],
  ];

  it.each(
    providers.flatMap((provider) =>
      temporary.map(([status, body]) => ({ provider, status, body }))
    )
  )(
    '$provider.identifier: status $status with $body is not a rejection',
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

  it('youtube: preserves Google response on RefreshTokenRejected for invalid_rapt messaging', async () => {
    const provider = new YoutubeProvider();
    (
      jest.spyOn(
        google.auth.OAuth2.prototype,
        'refreshAccessToken'
      ) as jest.SpyInstance
    ).mockRejectedValueOnce(
      Object.assign(new Error('invalid_grant'), {
        response: {
          status: 400,
          data: {
            error: 'invalid_grant',
            error_subtype: 'invalid_rapt',
            error_description: 'reauth related error (invalid_rapt)',
          },
        },
      })
    );

    const err = await failure(provider);
    expect(err).toBeInstanceOf(RefreshTokenRejected);
    expect(provider.refreshErrorMessage(err)).toContain(
      'mark Postiz as a trusted app'
    );
  });

  it.each([new TiktokProvider(), new LinkedinPageProvider()])(
    '$identifier: keeps the new tokens when loading the profile fails',
    async (provider) => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(
          Response.json({ access_token: 'token-B', refresh_token: 'refresh-B' })
        )
        .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));

      const err = await failure(provider);
      expect(err).toBeInstanceOf(RefreshedWithoutProfile);
      expect(err.tokens).toMatchObject({
        accessToken: 'token-B',
        refreshToken: 'refresh-B',
      });
    }
  );

  it.each([new ThreadsProvider(), new InstagramStandaloneProvider()])(
    '$identifier: keeps the new token when loading the profile fails',
    async (provider) => {
      jest
        .spyOn(global, 'fetch')
        .mockImplementation(async () => new Response('Bad', { status: 400 }))
        .mockResolvedValueOnce(Response.json({ access_token: 'token-B' }));

      const err = await failure(provider);
      expect(err).toBeInstanceOf(RefreshedWithoutProfile);
      // These platforms refresh with the access token itself.
      expect(err.tokens).toMatchObject({
        accessToken: 'token-B',
        refreshToken: 'token-B',
      });
    }
  );
});
