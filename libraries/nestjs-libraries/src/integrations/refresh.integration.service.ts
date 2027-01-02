import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { Integration } from '@prisma/client';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import {
  AuthTokenDetails,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { TemporalService } from 'nestjs-temporal-core';
import {
  RefreshedWithoutProfile,
  RefreshTokenRejected,
} from '@gitroom/nestjs-libraries/integrations/token.refresh.errors';

const READER_DEADLINE = 60_000;
// Well past the usual HTTP timeouts, for clients that never give up.
const FORGET_HUNG_REFRESH = 15 * 60_000;

const isUsable = (integration: Integration) =>
  !integration.deletedAt &&
  !integration.disabled &&
  !integration.refreshNeeded &&
  !integration.inBetweenSteps;

@Injectable()
export class RefreshIntegrationService {
  private analyticsRefreshes = new Map<string, Promise<boolean>>();

  constructor(
    private _integrationManager: IntegrationManager,
    @Inject(forwardRef(() => IntegrationService))
    private _integrationService: IntegrationService,
    private _temporalService: TemporalService
  ) {}

  /**
   * Refresh for analytics reads, which run often and unattended. The channel is
   * only disconnected when the platform rejects the refresh token. Any other
   * failure is thrown, so a later read can try again.
   */
  async refreshForAnalytics(
    integration: Integration
  ): Promise<false | AuthTokenDetails> {
    // Some platforms accept a refresh token once, and LinkedIn pages behind one
    // login hold the same one, so reads share the refresh by its token.
    const key = integration.refreshToken || integration.id;

    // A reader that gives up must not start a second refresh. The first one may
    // already have used the refresh token without having saved the new one.
    let refresh = this.analyticsRefreshes.get(key);
    if (!refresh) {
      refresh = this.refreshOrThrow(integration);
      this.analyticsRefreshes.set(key, refresh);

      const forget = () => {
        clearTimeout(hung);
        if (this.analyticsRefreshes.get(key) === refresh) {
          this.analyticsRefreshes.delete(key);
        }
      };
      const hung = setTimeout(forget, FORGET_HUNG_REFRESH);
      hung.unref();
      refresh.then(forget, forget);
    }

    let deadline: NodeJS.Timeout;
    try {
      const renewed = await Promise.race([
        refresh,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error('The token refresh took too long')),
            READER_DEADLINE
          );
        }),
      ]);
      if (!renewed) {
        return false;
      }
    } finally {
      clearTimeout(deadline!);
    }

    // The channel may have been reconnected, disabled or deleted meanwhile.
    const latest = await this.reload(integration);
    return !!latest && isUsable(latest) && this.savedTokens(latest);
  }

  /** Returns whether newer tokens have been saved. */
  private async refreshOrThrow(integration: Integration): Promise<boolean> {
    const before = await this.reload(integration);
    if (!before || !isUsable(before)) {
      return false;
    }
    if (this.wasRenewed(integration, before)) {
      return true;
    }

    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      if (!integration.refreshToken) {
        throw new RefreshTokenRejected('There is no refresh token');
      }

      const tokens = await socialProvider
        .refreshToken(integration.refreshToken)
        .catch((err) => {
          if (err instanceof RefreshedWithoutProfile) {
            return err.tokens;
          }
          throw err;
        });
      if (!tokens?.accessToken) {
        throw new Error('The token refresh returned no access token');
      }

      // reConnect is skipped: where tokens can be refreshed it returns the same
      // access token, and a failure there would lose the new tokens.
      await this._integrationService.saveRefreshedTokens(
        integration,
        !!socialProvider.oneTimeToken,
        tokens
      );
      return true;
    } catch (err) {
      if (!(err instanceof RefreshTokenRejected)) {
        throw err;
      }

      // Posting may have used this refresh token first and saved new ones.
      const after = await this.reload(integration);
      if (after && this.wasRenewed(integration, after)) {
        return true;
      }

      await this._integrationService.disconnectChannel(
        integration.organizationId,
        integration
      );
      return false;
    }
  }

  private wasRenewed(before: Integration, after: Integration) {
    return (
      after.token !== before.token || after.refreshToken !== before.refreshToken
    );
  }

  private reload(integration: Integration) {
    return this._integrationService.getIntegrationById(
      integration.organizationId,
      integration.id
    );
  }

  private savedTokens(integration: Integration): AuthTokenDetails {
    return {
      id: integration.internalId,
      name: integration.name,
      accessToken: integration.token,
      refreshToken: integration.refreshToken || '',
      picture: integration.picture || '',
      username: integration.profile || '',
    };
  }

  async refresh(integration: Integration, cause = ''): Promise<false | AuthTokenDetails> {
    if (
      integration.refreshNeeded ||
      integration.disabled ||
      integration.deletedAt ||
      integration.inBetweenSteps
    ) {
      return false as const;
    }

    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    const refresh = await this.refreshProcess(integration, socialProvider, cause);

    if (!refresh) {
      return false as const;
    }

    await this._integrationService.createOrUpdateIntegration(
      undefined,
      !!socialProvider.oneTimeToken,
      integration.organizationId,
      integration.name,
      integration.picture!,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      refresh.accessToken,
      refresh.refreshToken,
      refresh.expiresIn,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      // Another admin may have reconnected the page in the meantime.
      integration.rootInternalId || integration.internalId
    );

    return refresh;
  }

  public async setBetweenSteps(integration: Integration, cause = '') {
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

  public async startRefreshWorkflow(orgId: string, id: string, integration: SocialProvider) {
    if (!integration.refreshCron) {
      return false;
    }

    return this._temporalService.client
      .getRawClient()
      ?.workflow.start(`refreshTokenWorkflow`, {
        workflowId: `refresh_${id}`,
        args: [{integrationId: id, organizationId: orgId}],
        taskQueue: 'main',
        workflowIdConflictPolicy: 'TERMINATE_EXISTING',
      });
  }

  private async refreshProcess(
    integration: Integration,
    socialProvider: SocialProvider,
    cause = ''
  ): Promise<AuthTokenDetails | false> {
    const refresh: false | AuthTokenDetails = await socialProvider
      .refreshToken(integration.refreshToken)
      .catch((err) => false);

    if (!refresh || !refresh.accessToken) {
      await this._integrationService.disconnectChannel(
        integration.organizationId,
        integration,
        cause
      );

      return false;
    }

    if (
      !socialProvider.reConnect ||
      integration.rootInternalId === integration.internalId
    ) {
      return refresh;
    }

    const reConnect = await socialProvider.reConnect(
      integration.rootInternalId,
      integration.internalId,
      refresh.accessToken
    );

    return {
      ...refresh,
      ...reConnect,
    };
  }
}
