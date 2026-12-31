import { getTokenScopes } from '@gitroom/nestjs-libraries/chat/async.storage';
import type { TokenPermission } from '@gitroom/nestjs-libraries/database/prisma/api-tokens/api-token.service';

export const ensureToolPermission = (permission: TokenPermission) => {
  const scopes = getTokenScopes();
  if (!scopes) {
    return;
  }

  if (!scopes.permissions.includes(permission)) {
    throw new Error(`Token does not have ${permission} permission`);
  }

  // ApiTokenService maps tokens issued without channel restrictions to null.
  // An explicit empty intersection must never become an unfiltered query.
  if (scopes.integrationIds?.length === 0) {
    throw new Error('Token has no allowed integrations');
  }
};

export const getAllowedToolIntegrationIds = () =>
  getTokenScopes()?.integrationIds ?? undefined;

export const ensureOrgWideToolAccess = () => {
  if (getAllowedToolIntegrationIds() !== undefined) {
    throw new Error(
      'Integration-restricted tokens cannot access organization-wide tools'
    );
  }
};

export const isToolIntegrationAllowed = (integrationId: string) => {
  const allowedIds = getAllowedToolIntegrationIds();
  return allowedIds === undefined || allowedIds.includes(integrationId);
};
