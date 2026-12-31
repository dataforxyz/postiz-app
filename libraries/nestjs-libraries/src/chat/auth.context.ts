import type { ChannelsContext } from '@gitroom/backend/api/routes/copilot.controller';
import type { RequestContext } from '@mastra/core/request-context';
import type { ToolExecutionContext } from '@mastra/core/tools';
import type { Organization, Role } from '@prisma/client';
import { getContext } from '@gitroom/nestjs-libraries/chat/async.storage';
import {
  ensureOrgWideToolAccess,
  ensureToolPermission,
} from '@gitroom/nestjs-libraries/chat/tools/token-scope.utils';
import type { TokenPermission } from '@gitroom/nestjs-libraries/database/prisma/api-tokens/api-token.service';
import type { SocialPlatform } from '@gitroom/nestjs-libraries/integrations/integration.manager';

// MCP credentials and scopes come from the same authenticated request. Only
// the in-app agent gets its organization from CopilotController instead.
export const checkAuth = (
  context: ToolExecutionContext,
  permission: TokenPermission,
  access?: 'organization' | 'admin'
): Organization => {
  const request = getContext();
  let organization = request?.auth;
  let role = request?.role;
  if (!request && !context?.mcp) {
    const appContext = context?.requestContext as
      | RequestContext<ChannelsContext>
      | undefined;
    const value = appContext?.get('organization');
    if (typeof value === 'string') {
      const org: Organization & { users?: { role: Role }[] } =
        JSON.parse(value);
      organization = org;
      role = org?.users?.[0]?.role;
    }
  }
  if (!organization?.id || organization.deletedAt) {
    throw new Error('Organization not found');
  }
  ensureToolPermission(permission);
  if (access) {
    ensureOrgWideToolAccess();
  }
  if (access === 'admin' && role !== 'ADMIN' && role !== 'SUPERADMIN') {
    throw new Error('Organization administrator required');
  }
  return organization;
};

// Whether a tool may touch a channel (or a post of a channel) of this provider:
// always, unless it runs on the MCP endpoint of a single platform
export const onPlatform = (
  platform: SocialPlatform | undefined,
  providerIdentifier?: string
) =>
  !platform ||
  (!!providerIdentifier && platform.providers.includes(providerIdentifier));
