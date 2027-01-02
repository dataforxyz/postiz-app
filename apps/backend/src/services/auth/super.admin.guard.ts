import {
  CanActivate,
  ExecutionContext,
  HttpException,
  Injectable,
} from '@nestjs/common';
import { Request } from 'express';
import { RequestTokenScopes } from './token-scopes';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';

@Injectable()
export class SuperAdminGuard implements CanActivate {
  constructor(private _organizationService: OrganizationService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (process.env.ENABLE_PUBLIC_SUPER_ADMIN_API !== 'true') {
      throw new HttpException({ msg: 'Not found' }, 404);
    }

    const { authOrgId, isOAuthApp, tokenScopes } = context
      .switchToHttp()
      .getRequest<
        Request & {
          authOrgId?: string;
          isOAuthApp?: boolean;
          tokenScopes?: RequestTokenScopes;
        }
      >();

    if (
      !authOrgId ||
      isOAuthApp ||
      tokenScopes ||
      !(await this._organizationService.canUseSuperAdminApi(authOrgId))
    ) {
      throw new HttpException({ msg: 'Unauthorized' }, 403);
    }

    return true;
  }
}
