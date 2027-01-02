import { HttpStatus, Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { Organization, Role } from '@prisma/client';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { OAuthService } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { HttpForbiddenException } from '@gitroom/nestjs-libraries/services/exception.filter';
import { ApiTokenService } from '@gitroom/nestjs-libraries/database/prisma/api-tokens/api-token.service';
import { enrichHttpExceptionBody } from '@gitroom/nestjs-libraries/integrations/postiz-auth-contract';
import { setSentryUserContext } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';
import { RequestTokenScopes } from './token-scopes';

@Injectable()
export class PublicAuthMiddleware implements NestMiddleware {
  private readonly _logger = new Logger(PublicAuthMiddleware.name);

  constructor(
    private _organizationService: OrganizationService,
    private _oauthService: OAuthService,
    private _apiTokenService: ApiTokenService
  ) {}

  private unauthorized(res: Response, msg: string) {
    res
      .status(HttpStatus.UNAUTHORIZED)
      .json(enrichHttpExceptionBody({ msg }, HttpStatus.UNAUTHORIZED));
  }

  async use(req: Request, res: Response, next: NextFunction) {
    const header = req.headers.authorization || req.headers.Authorization;
    const auth =
      typeof header === 'string'
        ? header.replace(/^Bearer\s+/i, '').trim()
        : '';
    if (!auth) {
      return this.unauthorized(res, 'No API Key found');
    }

    try {
      let org: Organization & { subscription?: unknown };
      let role: Role = 'SUPERADMIN';
      let oauthUserId: string | undefined;
      let tokenScopes: RequestTokenScopes = null;
      const isOAuthApp = auth.startsWith('pos_');

      if (isOAuthApp) {
        const authorization = await this._oauthService.getOrgByOAuthToken(auth);
        if (!authorization) {
          return this.unauthorized(res, 'Invalid Postiz API token');
        }

        org = authorization.organization;
        role = authorization.role;
        oauthUserId = authorization.userId;
      } else {
        const validated = await this._apiTokenService.validateToken(auth);
        org = validated
          ? await this._organizationService.getOrgById(validated.orgId)
          : await this._organizationService.getOrgByApiKey(auth);
        if (!org || org.deletedAt) {
          return this.unauthorized(res, 'Invalid API key');
        }
        if (validated) {
          tokenScopes = {
            permissions: validated.permissions,
            integrationIds: validated.integrationIds,
          };
        }
      }

      if (process.env.STRIPE_SECRET_KEY && !org.subscription) {
        res
          .status(HttpStatus.UNAUTHORIZED)
          .json({ msg: 'No subscription found' });
        return;
      }

      // Scoped and OAuth tokens always act within their original organization,
      // even if a client sends a default x-postiz-org header on every call.
      const authOrgId = org.id;
      const canSelectOrg =
        !isOAuthApp &&
        !tokenScopes &&
        process.env.ENABLE_PUBLIC_SUPER_ADMIN_API === 'true';
      const includeDeleted =
        canSelectOrg && req.headers['x-postiz-include-deleted'] === 'true';
      const overrideHeader = req.headers['x-postiz-org'];
      const overrideOrgId =
        typeof overrideHeader === 'string' && overrideHeader.trim();

      if (canSelectOrg && overrideOrgId) {
        if (!(await this._organizationService.canUseSuperAdminApi(authOrgId))) {
          res.status(HttpStatus.FORBIDDEN).json({ msg: 'Unauthorized' });
          return;
        }

        const overrideOrg =
          await this._organizationService.getOrgByIdWithSubscription(
            overrideOrgId
          );
        if (!overrideOrg || (overrideOrg.deletedAt && !includeDeleted)) {
          res
            .status(HttpStatus.NOT_FOUND)
            .json({ msg: 'Organization not found' });
          return;
        }

        org = overrideOrg;
        this._logger.log(
          `Organization override performed by organization ${authOrgId}: acting as ${org.id} on ${req.method} ${req.path}`
        );
      }

      Object.assign(req, {
        org: { ...org, users: [{ role, users: { role } }] },
        authOrgId,
        includeDeleted,
        isOAuthApp,
        oauthUserId,
        tokenScopes,
      });
      setSentryUserContext({ orgId: org.id, paymentId: org.paymentId });
    } catch {
      throw new HttpForbiddenException();
    }
    next();
  }
}
