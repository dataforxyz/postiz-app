import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  SetMetadata,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { hasTokenPermission, RequestTokenScopes } from '../token-scopes';

const TOKEN_PERMISSION_KEY = 'token_permission';
const ORG_WIDE_TOKEN_KEY = 'org_wide_token';

export const RequiresTokenPermission = (permission: 'read' | 'write') =>
  SetMetadata(TOKEN_PERMISSION_KEY, permission);

export const RequiresOrgWideToken = () => SetMetadata(ORG_WIDE_TOKEN_KEY, true);

@Injectable()
export class ScopeGuard implements CanActivate {
  constructor(private _reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiresOrgWide = this._reflector.getAllAndOverride<boolean>(
      ORG_WIDE_TOKEN_KEY,
      [context.getHandler(), context.getClass()]
    );
    const requiredPermission = this._reflector.getAllAndOverride<
      'read' | 'write'
    >(TOKEN_PERMISSION_KEY, [context.getHandler(), context.getClass()]);

    const request = context
      .switchToHttp()
      .getRequest<Request & { tokenScopes?: RequestTokenScopes }>();

    // Unrestricted issuance is represented by null. A computed empty
    // intersection must not turn into a query without a channel filter.
    if (request.tokenScopes?.integrationIds?.length === 0) {
      throw new ForbiddenException('Token has no allowed integrations');
    }

    if (
      requiresOrgWide &&
      request.tokenScopes &&
      request.tokenScopes.integrationIds !== null
    ) {
      throw new ForbiddenException(
        'Integration-restricted tokens cannot access organization-wide routes'
      );
    }

    if (
      !requiredPermission ||
      hasTokenPermission(request.tokenScopes ?? null, requiredPermission)
    ) {
      return true;
    }

    throw new ForbiddenException('Token does not have required permission');
  }
}
