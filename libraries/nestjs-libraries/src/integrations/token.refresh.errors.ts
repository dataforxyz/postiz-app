import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import type { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  isMetaTokenExpiredOrRevoked,
  parseMetaGraphError,
} from '@gitroom/nestjs-libraries/integrations/social/meta-graph';

/**
 * Thrown by a provider's refreshToken only when the platform says the refresh
 * token itself is no longer valid, so the user has to reconnect. Every other
 * error may be temporary.
 */
export class RefreshTokenRejected extends Error {}

/**
 * The tokens were renewed but loading the profile afterwards failed. Platforms
 * that replace the refresh token have already retired the stored one, so losing
 * these tokens would lose the connection.
 */
export class RefreshedWithoutProfile extends Error {
  constructor(public tokens: AuthTokenDetails) {
    super('Tokens were refreshed but the profile could not be loaded');
  }
}

// A 400 with one of these is about the platform or our app, not the user's token.
const NOT_ABOUT_THE_TOKEN = [
  'server_error',
  'internal_error',
  'temporarily_unavailable',
  'rate_limit_exceeded',
  'invalid_client',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
];

export function tokenRefreshError(status: number, body: any): Error {
  const code = body?.error;
  const metaError = parseMetaGraphError(JSON.stringify(body ?? null));
  const rejected = metaError
    ? isMetaTokenExpiredOrRevoked(metaError)
    : code === 'invalid_grant' ||
      (status === 400 &&
        !!body &&
        typeof body === 'object' &&
        !NOT_ABOUT_THE_TOKEN.includes(code));

  const message = `Token refresh failed with status ${status} (${
    metaError?.code ?? code ?? 'no error code'
  })`;
  return rejected ? new RefreshTokenRejected(message) : new Error(message);
}

export async function readRefreshedTokens(response: Response): Promise<any> {
  const body: any = await response.json().catch((): undefined => undefined);
  if (!body?.access_token) {
    throw tokenRefreshError(response.status, body);
  }
  return body;
}

export function throwGoogleRefreshError(err: any): never {
  throw err?.response
    ? tokenRefreshError(err.response.status, err.response.data)
    : err;
}

// Threads refreshes through SocialAbstract.fetch, which has read the response.
export function throwThreadsRefreshError(err: any): never {
  const metaError = parseMetaGraphError(err?.details?.[0]?.json ?? '');
  throw err instanceof RefreshToken || isMetaTokenExpiredOrRevoked(metaError)
    ? new RefreshTokenRejected(err.message)
    : err;
}
