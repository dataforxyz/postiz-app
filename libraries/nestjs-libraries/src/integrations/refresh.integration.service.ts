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
    integration: Integration,
    cause = ''
  ): Promise<false | AuthTokenDetails> {
    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    // Some platforms accept a refresh token once, and LinkedIn pages behind one
    // login hold the same one, so reads share the refresh by its token.
    // Non-oneTimeToken providers only update the initiating row in
    // saveRefreshedTokens, so sibling channels copied from one login must
    // refresh by integration.id instead of sharing a refresh that only saves
    // one row.
    const key =
      socialProvider?.oneTimeToken &&
      integration.rootInternalId &&
      integration.refreshToken
        ? `${integration.rootInternalId}:${integration.refreshToken}`
        : integration.id;

    // A reader that gives up must not start a second refresh. The first one may
    // already have used the refresh token without having saved the new one.
    let refresh = this.analyticsRefreshes.get(key);
    if (!refresh) {
      refresh = this.refreshOrThrow(integration, cause);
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
  private async refreshOrThrow(
    integration: Integration,
    cause = ''
  ): Promise<boolean> {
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

      const message = socialProvider.refreshErrorMessage?.(err) || cause;
      await this._integrationService.disconnectChannel(
        integration.organizationId,
        integration,
        ...(message ? [message] : [])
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
      // Another admin may have reconnected the page in the meantime.
      integration.rootInternalId || integration.internalId,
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
