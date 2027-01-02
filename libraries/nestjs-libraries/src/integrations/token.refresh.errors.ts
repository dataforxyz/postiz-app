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

// LinkedIn answers a dead refresh token with the same invalid_request code it
// uses for malformed requests, so only the description tells them apart.
// Pinterest sends a numeric code it does not document.
const REJECTED_DESCRIPTION =
  /refresh[ _]token (is |has )?(been )?(invalid|expired|revoked)|(invalid|expired|revoked) refresh[ _]token/i;

export function tokenRefreshError(status: number, body: any): Error {
  const metaError = parseMetaGraphError(JSON.stringify(body ?? null));
  const code = metaError?.code ?? body?.error ?? body?.code;
  const rejected =
    status !== 429 &&
    status < 500 &&
    (code === 'invalid_grant' ||
      (isMetaTokenExpiredOrRevoked(metaError) && !metaError?.is_transient) ||
      ((code === 'invalid_request' || typeof code === 'number') &&
        REJECTED_DESCRIPTION.test(
          body?.error_description ?? body?.message ?? ''
        )));

  const message = `Token refresh failed with status ${status} (${
    code ?? 'no error code'
  })`;
  return rejected ? new RefreshTokenRejected(message) : new Error(message);
}

/**
 * Platforms can report an invalid access token while they are failing. Analytics
 * must not refresh or disconnect a channel because of such an answer.
 */
export function isTemporaryAnswer(err: any): boolean {
  return (
    err?.httpStatus === 429 || err?.httpStatus >= 500 || !!err?.isTransient
  );
}

export async function readRefreshedTokens(response: Response): Promise<any> {
  const body: any = await response.json().catch((): undefined => undefined);
  if (!body?.access_token) {
    throw tokenRefreshError(response.status, body);
  }
  return body;
}

export function throwGoogleRefreshError(err: any): never {
  if (!err?.response) {
    throw err;
  }
  const wrapped = tokenRefreshError(err.response.status, err.response.data);
  (wrapped as any).response = err.response;
  throw wrapped;
}

// Threads refreshes through SocialAbstract.fetch, which has read the response
// and treats any unknown 401 as an expired token. An error without a status
// never got an answer.
export function throwThreadsRefreshError(err: any): never {
  const metaError = parseMetaGraphError(err?.details?.[0]?.json ?? '');
  throw err?.httpStatus && metaError
    ? tokenRefreshError(err.httpStatus, { error: metaError })
    : err;
}
