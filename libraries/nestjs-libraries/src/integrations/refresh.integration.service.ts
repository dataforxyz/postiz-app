import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { Integration } from '@prisma/client';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import {
  AuthTokenDetails,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { TemporalService } from 'nestjs-temporal-core';
import { timer } from '@gitroom/helpers/utils/timer';

@Injectable()
export class RefreshIntegrationService {
  constructor(
    private _integrationManager: IntegrationManager,
    @Inject(forwardRef(() => IntegrationService))
    private _integrationService: IntegrationService,
    private _temporalService: TemporalService
  ) {}

  private unavailable(integration: Integration, selectingPage = false) {
    return (
      !integration ||
      typeof integration.token !== 'string' ||
      integration.refreshNeeded ||
      integration.disabled ||
      integration.deletedAt ||
      (integration.inBetweenSteps && !selectingPage)
    );
  }

  refresh(integration: Integration, cause = '') {
    return this.renew(integration, cause, false);
  }

  // The interactive page picker can renew an unfinished login. Workers,
  // analytics and posting must still skip all pending channels.
  refreshForPageSelection(integration: Integration) {
    return this.renew(integration, '', true);
  }

  private async renew(
    integration: Integration,
    cause: string,
    selectingPage: boolean
  ): Promise<false | AuthTokenDetails> {
    if (this.unavailable(integration, selectingPage)) {
      return false;
    }

    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (
      !provider ||
      (selectingPage &&
        !this._integrationService.needsPageSelection(integration, provider))
    ) {
      return false;
    }

    let refresh: AuthTokenDetails | undefined;
    let refreshError: unknown;
    if (provider.supportsTokenRefresh !== false) {
      try {
        refresh = await provider.refreshToken(integration.refreshToken);
      } catch (err) {
        refreshError = err;
      }
    }

    if (!refresh?.accessToken?.trim()) {
      // Another post or analytics call may have used the same one-time
      // refresh token and be about to store its replacement. Never write a
      // token we recovered from storage back over a more recent reconnect.
      if (provider.supportsTokenRefresh !== false) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const rotated = await this.rotatedToken(integration, selectingPage);
          if (rotated !== undefined) {
            return rotated;
          }
          if (attempt < 2) {
            await timer(1000 * (attempt + 1));
          }
        }
      }

      if (selectingPage) {
        return false;
      }
      await this._integrationService.disconnectChannel(
        integration.organizationId,
        integration,
        provider.refreshErrorMessage?.(refreshError) || cause
      );
      return false;
    }

    if (
      !selectingPage &&
      provider.reConnect &&
      integration.rootInternalId !== integration.internalId
    ) {
      const page = await provider.reConnect(
        integration.rootInternalId,
        integration.internalId,
        refresh.accessToken
      );
      if (
        !page?.accessToken?.trim() ||
        String(page.id) !== integration.internalId
      ) {
        throw new Error('Could not reconnect the selected channel');
      }
      refresh = { ...refresh, ...page };
    }

    // Some providers rotate only the access token.
    refresh.refreshToken ||= integration.refreshToken;
    const saved = await this._integrationService.createOrUpdateIntegration(
      undefined,
      // A legacy page id names no login. Other organizations can have
      // channels of that page belonging to different logins.
      !selectingPage &&
        !!provider.oneTimeToken &&
        !provider.isPageId?.(integration.rootInternalId || ''),
      integration.organizationId,
      integration.name,
      undefined,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      refresh.accessToken,
      refresh.refreshToken,
      refresh.expiresIn,
      undefined,
      !!integration.inBetweenSteps,
      undefined,
      undefined,
      undefined,
      undefined,
      integration.rootInternalId ?? null,
      { id: integration.id, token: integration.token }
    );

    return saved
      ? refresh
      : (await this.rotatedToken(integration, selectingPage)) || false;
  }

  // undefined means the original credentials are still in use. false means
  // the channel changed or is no longer available, so this attempt must stop.
  private async rotatedToken(
    integration: Integration,
    selectingPage: boolean
  ): Promise<AuthTokenDetails | false | undefined> {
    const stored = await this._integrationService.getIntegrationById(
      integration.organizationId,
      integration.id
    );
    if (
      this.unavailable(stored, selectingPage) ||
      !!stored.inBetweenSteps !== !!integration.inBetweenSteps ||
      stored.internalId !== integration.internalId ||
      stored.providerIdentifier !== integration.providerIdentifier ||
      (stored.rootInternalId ?? null) !== (integration.rootInternalId ?? null)
    ) {
      return false;
    }
    if (stored.token === integration.token) {
      return stored.refreshToken === integration.refreshToken
        ? undefined
        : false;
    }

    const expiresIn = stored.tokenExpiration
      ? Math.floor((stored.tokenExpiration.getTime() - Date.now()) / 1000)
      : undefined;
    if (!stored.token.trim() || (expiresIn !== undefined && expiresIn <= 0)) {
      return false;
    }
    return {
      id: stored.internalId,
      name: stored.name,
      username: stored.profile || '',
      picture: stored.picture || '',
      accessToken: stored.token,
      refreshToken: stored.refreshToken,
      expiresIn,
    };
  }

  public async setBetweenSteps(integration: Integration, cause = '') {
    if (this.unavailable(integration)) {
      return;
    }
    const newlySet = await this._integrationService.setBetweenRefreshSteps(
      integration.id,
      integration.token
    );
    if (newlySet) {
      await this._integrationService.informAboutRefreshError(
        integration.organizationId,
        integration,
        cause
      );
    }
  }

  public async startRefreshWorkflow(
    orgId: string,
    id: string,
    integration: SocialProvider
  ) {
    if (!integration.refreshCron) {
      return false;
    }

    return this._temporalService.client
      .getRawClient()
      ?.workflow.start('refreshTokenWorkflow', {
        workflowId: `refresh_${id}`,
        args: [{ integrationId: id, organizationId: orgId }],
        taskQueue: 'main',
        workflowIdConflictPolicy: 'TERMINATE_EXISTING',
      });
  }
}
