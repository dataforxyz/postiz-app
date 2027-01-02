// Keep the Facebook Login dialog, code exchange and Graph calls on the same release.
// Meta's version calendar: https://developers.facebook.com/docs/graph-api/changelog/versions/
export const META_GRAPH_VERSION = 'v25.0';
export const FACEBOOK_GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
export const FACEBOOK_LOGIN = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;

export interface MetaGraphErrorPayload {
  code?: number;
  error_subcode?: number;
  message?: string;
  type?: string;
  is_transient?: boolean;
}

export function parseMetaGraphError(
  body: string
): MetaGraphErrorPayload | null {
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed.error === 'object' && parsed.error !== null) {
      return parsed.error as MetaGraphErrorPayload;
    }
  } catch {
    // Non-JSON error body
  }
  return null;
}

export function isMetaTokenExpiredOrRevoked(
  metaError: MetaGraphErrorPayload | null
): boolean {
  // Meta Graph OAuthException code 190 covers expired, revoked, invalidated,
  // and checkpointed access tokens (e.g. subcodes 458, 459, 460, 463, 464, 467, 490).
  return metaError?.code === 190;
}
