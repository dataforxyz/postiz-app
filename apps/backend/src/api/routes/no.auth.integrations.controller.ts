import {
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { connectBrowser } from '@gitroom/backend/services/auth/auth.middleware';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { ConnectIntegrationDto } from '@gitroom/nestjs-libraries/dtos/integrations/connect.integration.dto';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import { ApiTags } from '@nestjs/swagger';
import { NotEnoughScopesFilter } from '@gitroom/nestjs-libraries/integrations/integration.missing.scopes';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { NotEnoughScopes } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { createPostizCallbackJwt } from '@gitroom/backend/api/routes/postiz.callback-jwt';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { ThrottlerRealIpGuard } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { PermissionsService } from '@gitroom/backend/services/auth/permissions/permissions.service';

@ApiTags('Integrations')
@Controller('/integrations')
export class NoAuthIntegrationsController {
  constructor(
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _organizationService: OrganizationService,
    private _permissionsService: PermissionsService
  ) {}

  @Get('/')
  getIntegrations() {
    return this._integrationManager.getAllIntegrations();
  }

  @Post('/social-connect/:integration')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  @UseFilters(new NotEnoughScopesFilter())
  async connectSocialMedia(
    @Param('integration') integration: string,
    @Body() body: ConnectIntegrationDto,
    @Req() req: Request
  ) {
    try {
      return await this.connectSocialInternal(integration, body, req);
    } catch (err) {
      // A link with a redirect URL sends the person back with the reason
      if (err instanceof NotEnoughScopes) {
        throw new NotEnoughScopes(
          err.message,
          (await ioRedis.get(`redirect:${body.state}`)) || undefined
        );
      }
      throw err;
    }
  }

  private async connectSocialInternal(
    integration: string,
    body: ConnectIntegrationDto,
    req: Request
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new Error('Integration not allowed');
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegration(integration);

    // Every connect starts from an auth URL, which stored a code verifier and
    // the provider under the state: a state only connects that provider, and
    // credential providers (which don't use the verifier) still need it, so
    // their state can't be reused once it connected a channel
    const storedVerifier = await ioRedis.get(`login:${body.state}`);
    const stateProvider = await ioRedis.get(`provider:${body.state}`);
    const getCodeVerifier = integrationProvider.customFields
      ? 'none'
      : storedVerifier;
    const organization = await ioRedis.get(`organization:${body.state}`);
    if (!storedVerifier || (stateProvider && stateProvider !== integration)) {
      // The state expires after an hour and is deleted once used (page reload)
      console.log(
        `Connect link expired or already used for ${integration} in organization ${organization}`
      );
      throw new HttpException(
        'This connection link expired or was already used, please connect the channel again',
        400
      );
    }

    if (!organization) {
      throw new Error('Organization not found');
    }

    const org = await this._organizationService.getOrgById(organization);
    if (!org || org.deletedAt) {
      throw new HttpException('Organization not found', 404);
    }

    // The dashboard and the connect link page leave a cookie in the browser
    // that asked for the connection. A browser without it was only sent the
    // platform's link, so its owner is told where the channel goes and asked
    // first. Nothing of the state is used up, the page sends it again.
    // Without HTTPS the frontend and the backend share no cookies
    const browser = await ioRedis.get(`browser:${body.state}`);
    if (
      !process.env.NOT_SECURED &&
      !body.confirmed &&
      (!browser || browser !== req.cookies?.connect)
    ) {
      throw new HttpException(
        {
          confirm: { platform: integrationProvider.name, workspace: org?.name },
        },
        428
      );
    }

    // Claim the verifier once. Credential providers allow corrected input,
    // so they claim it only after successful authentication below.
    const consumeState = async () => {
      if (!(await ioRedis.del(`login:${body.state}`))) {
        throw new HttpException('This connection link was already used', 400);
      }
    };
    if (!integrationProvider.customFields) {
      await consumeState();
    }

    // Keep the details for credential retries and for redirecting failures.
    // These keys expire with the state, and none can authorize a callback.
    const details = integrationProvider.externalUrl
      ? await ioRedis.get(`external:${body.state}`)
      : undefined;
    const refresh = await ioRedis.get(`refresh:${body.state}`);
    const refreshRow = await ioRedis.get(`refreshRow:${body.state}`);
    const onboarding = await ioRedis.get(`onboarding:${body.state}`);
    const returnURL = await ioRedis.get(`redirect:${body.state}`);

    // a sign-in cancelled or denied on the platform comes back without a code
    if (!body.code) {
      console.log(
        `Connect rejected for ${integration} in organization ${org.id}: no code in the callback`
      );
      throw new NotEnoughScopes('Authentication failed');
    }

    // the login that did a reconnect, the channel's root moves to it
    let reconnectedBy: string | undefined;
    const {
      error,
      accessToken,
      expiresIn,
      refreshToken,
      id,
      pickerId,
      name,
      picture,
      username,
      additionalSettings,
      scopes,
    } = await new Promise<AuthTokenDetails>(async (res) => {
      try {
        const auth = await integrationProvider.authenticate(
          {
            code: body.code,
            codeVerifier: getCodeVerifier,
            refresh: body.refresh,
          },
          details ? JSON.parse(details) : undefined
        );

        if (typeof auth === 'string') {
          return res({
            error: auth,
            accessToken: '',
            id: '',
            name: '',
            picture: '',
            username: '',
            additionalSettings: [],
          });
        }

        if (refresh && integrationProvider.reConnect) {
          console.log('reconnect');
          // Without it, we can't tell whose tokens these are.
          if (!auth.id) {
            throw new Error('The platform did not say who logged in');
          }
          try {
            const newAuth = await integrationProvider.reConnect(
              auth.id,
              refresh,
              auth.accessToken
            );
            // reConnect only looks up the page, so these come from the login.
            // Keep the fresh refresh token, expiration and scopes from the new
            // authentication so the channel does not break on expiry.
            reconnectedBy = String(auth.id);
            return res({
              ...newAuth,
              refreshToken: auth.refreshToken,
              expiresIn: auth.expiresIn,
              scopes: auth.scopes,
            });
          } catch (err: any) {
            return res({
              error: err.message,
              accessToken: '',
              id: '',
              name: '',
              picture: '',
              username: '',
              additionalSettings: [],
            });
          }
        }

        return res(auth);
      } catch (err) {
        if (err instanceof NotEnoughScopes) {
          return res({
            error: err.message,
            accessToken: '',
            id: '',
            name: '',
            picture: '',
            username: '',
            additionalSettings: [],
          });
        }

        console.log(`Authentication failed for ${integration}:`, err);
        return res({
          error: 'Authentication failed',
          accessToken: '',
          id: '',
          name: '',
          picture: '',
          username: '',
          additionalSettings: [],
        });
      }
    });

    if (error) {
      if (returnURL) {
        throw new HttpException({ msg: error, returnURL }, 406);
      }
      throw new NotEnoughScopes(error);
    }

    if (!id) {
      if (returnURL) {
        throw new HttpException({ msg: 'Invalid API key', returnURL }, 406);
      }
      throw new NotEnoughScopes('Invalid API key');
    }

    let validName = name;
    if (!validName) {
      if (username) {
        validName = username.split('.')[0] ?? username;
      } else {
        validName = `Channel_${String(id).slice(0, 8)}`;
      }
    }

    if (
      process.env.STRIPE_PUBLISHABLE_KEY &&
      org.isTrailing &&
      (await this._integrationService.checkPreviousConnections(
        org.id,
        String(id)
      ))
    ) {
      throw new HttpException(returnURL ? { returnURL } : '', 412);
    }

    // Fetch pages if this is a two-step provider and not a refresh. Runs before
    // the channel is saved, so a failed fetch never leaves a channel behind
    let pages: any[] = [];
    if (integrationProvider.isBetweenSteps && !refresh) {
      try {
        // Check which method the provider uses (pages or companies)
        const fetchMethod =
          'pages' in integrationProvider
            ? 'pages'
            : 'companies' in integrationProvider
            ? 'companies'
            : null;

        if (fetchMethod) {
          // @ts-ignore - dynamic method call
          pages = await integrationProvider[fetchMethod](accessToken);
          if (!pages?.some((page) => !page.disabledReason)) {
            console.log(
              `No selectable pages for ${integration} in organization ${
                org.id
              }: ${pages?.length || 0} listed`
            );
          }
        }
      } catch (err) {
        console.log('Failed to fetch pages:', err);
        throw new NotEnoughScopes(
          err instanceof NotEnoughScopes
            ? err.message
            : 'We could not load the pages or accounts of this channel right now, please try connecting it again in a few minutes'
        );
      }
    }

    const rejectReconnect = () => {
      const msg = 'Please refresh the channel that needs to be refreshed';
      if (returnURL) {
        throw new HttpException({ msg, returnURL }, 406);
      }
      throw new NotEnoughScopes(msg);
    };

    // An integration-restricted token may only reconnect the row it was
    // issued for, never migrate providers or connect a different account.
    if (refreshRow && (!refresh || String(id) !== refresh)) {
      rejectReconnect();
    }

    if (refresh && String(id) !== String(refresh)) {
      // A reconnect that returns a different id is either the wrong account or
      // a channel migrating to another provider (MIGRATE_PROVIDERS) - the two
      // apps return different app-scoped ids, so the channel is matched by
      // profile and moved in place. Throws for anything else. Runs after every
      // check that can reject the connect, so a rejection can never leave a
      // half-migrated channel behind.
      try {
        await this._integrationService.migrateIntegration(
          org.id,
          refresh,
          integration,
          { id: String(id), username }
        );
      } catch (err) {
        if (returnURL && err instanceof NotEnoughScopes) {
          throw new HttpException({ msg: err.message, returnURL }, 406);
        }
        throw err;
      }
    } else if (!refresh) {
      // A fresh connect of a migration target for an account the org already
      // has on the source provider adopts that channel instead of creating a
      // duplicate. No-op for everything else.
      await this._integrationService.migrateIntegrationOnConnect(
        org.id,
        integration,
        { id: String(id), username }
      );
    }

    // A fresh login may need its own row until a page has been selected.
    // Keep the actual account ID for trial checks, refresh and reconnect.
    const pendingId =
      !refresh && integrationProvider.isBetweenSteps ? pickerId : undefined;
    const internalId = pendingId || String(id);
    const keepLoginId =
      !!pendingId ||
      (integrationProvider.oneTimeToken &&
        !(refresh && integrationProvider.reConnect));
    const existing = await this._integrationService.getIntegrationByInternalId(
      org.id,
      internalId
    );

    if (
      (refreshRow &&
        (existing?.id !== refreshRow ||
          existing.providerIdentifier !== integration)) ||
      (pendingId &&
        existing &&
        (!existing.inBetweenSteps ||
          existing.providerIdentifier !== integration))
    ) {
      rejectReconnect();
    }

    // The save matches a channel by its id alone, so an id the workspace
    // already has on another provider would take that channel over. Credential
    // and web3 providers get the id from what the person typed or from a
    // server they chose, not from the platform, so they never replace a
    // channel of another provider
    if (
      existing &&
      existing.providerIdentifier !== integration &&
      (integrationProvider.customFields ||
        integrationProvider.isWeb3 ||
        integrationProvider.externalUrl)
    ) {
      throw new NotEnoughScopes(
        'This account is already connected to this workspace as another channel'
      );
    }

    // The guard skips this route (no org on the request), and the plan was
    // checked when the auth URL was made, up to an hour ago
    if (!existing) {
      const ability = await this._permissionsService.check(
        org.id,
        org.createdAt,
        'USER',
        [[AuthorizationActions.Create, Sections.CHANNEL]]
      );
      if (!ability.can(AuthorizationActions.Create, Sections.CHANNEL)) {
        throw new NotEnoughScopes(
          'This Postiz workspace reached the channel limit of its plan, it has to be upgraded before another channel can be added'
        );
      }
    }

    if (integrationProvider.customFields) {
      await consumeState();
    }

    const createUpdate =
      await this._integrationService.createOrUpdateIntegration(
        additionalSettings,
        !!integrationProvider.oneTimeToken,
        org.id,
        validName.trim(),
        picture,
        'social',
        internalId,
        integration,
        accessToken,
        refreshToken,
        expiresIn,
        username,
        refresh ? false : integrationProvider.isBetweenSteps,
        // The verified state above decides whether the picker is complete.
        // A browser's refresh hint must not preserve an old pending flag.
        undefined,
        +body.timezone,
        details
          ? AuthService.fixedEncryption(details)
          : integrationProvider.customFields
          ? AuthService.fixedEncryption(
              Buffer.from(body.code, 'base64').toString()
            )
          : integrationProvider.isChromeExtension
          ? AuthService.fixedEncryption(
              Buffer.from(body.code, 'base64').toString()
            )
          : undefined,
        // A picker and channels sharing one-time tokens need the real login
        // as their root, including when the account reconnects a page.
        reconnectedBy || (keepLoginId ? String(id) : undefined),
        undefined,
        // Commit a scoped reconnect only if this same row is still current.
        refreshRow ? { id: refreshRow, token: existing.token } : undefined,
        scopes
      );

    if (!refresh && createUpdate.inBetweenSteps) {
      await ioRedis.set(
        `pageSelection:${body.state}`,
        createUpdate.id,
        'EX',
        3600
      );
    }
    // The verifier was already consumed. Clear the remaining callback inputs
    // only after success so confirmation and credential retries keep them.
    await ioRedis.del(
      `external:${body.state}`,
      `refresh:${body.state}`,
      `refreshRow:${body.state}`,
      `onboarding:${body.state}`,
      `redirect:${body.state}`
    );

    await this._integrationService
      .clearAnalyticsCache(
        org.id,
        createUpdate.id,
        integrationProvider.analyticsDays?.() || []
      )
      .catch(() => {});

    this._refreshIntegrationService
      .startRefreshWorkflow(org.id, createUpdate.id, integrationProvider)
      .catch((err) => {
        console.log(err);
      });

    const webhookUrl = await ioRedis.get(`webhookUrl:${body.state}`);
    if (webhookUrl) {
      const callbackEventId =
        (await ioRedis.get(`webhookEventId:${body.state}`)) || body.state;
      try {
        await fetch(webhookUrl, {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            params: createPostizCallbackJwt({
              apiKey: org.apiKey,
              jti: callbackEventId,
            }),
          }),
          // @ts-ignore — undici option, not in lib.dom fetch types
          dispatcher: getSsrfSafeDispatcher(),
        });
      } catch (err) {
        console.error('juston_connect_callback_failed', {
          state: body.state,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      await ioRedis.del(`webhookUrl:${body.state}`);
      await ioRedis.del(`webhookEventId:${body.state}`);
    }

    // A connect link without allowMultiple keeps the picker to one page
    const multiAdd =
      integrationProvider.multiAdd &&
      !(await ioRedis.get(`singlePage:${body.state}`));

    // Several pages can be picked: the picker marks the pages that are
    // already channels (a page id is the channel's internal id) and caps the
    // others at the free slots plus the one this login holds, without the
    // workspace's plan details reaching a connect link
    let maxNew: number | undefined;
    if (multiAdd && pages.length) {
      const connected = new Set(
        (await this._integrationService.getIntegrationsList(org.id))
          .filter((p) => !p.refreshNeeded)
          .map((p) => p.internalId)
      );
      pages = pages.map((page) => ({
        ...page,
        connected: connected.has(String(page.id)),
      }));
      const left = await this._permissionsService.channelsLeft(org.id);
      maxNew = left === undefined ? undefined : Math.max(1, left + 1);
    }

    const extensionToken = integrationProvider.isChromeExtension
      ? AuthService.signJWT({
          integrationId: createUpdate.id,
          organizationId: org.id,
          internalId: String(id),
          provider: integration,
        })
      : undefined;

    // Only return public fields, even if the stored integration gains new
    // credential columns in a later release.
    return {
      id: createUpdate.id,
      internalId: createUpdate.internalId,
      organizationId: createUpdate.organizationId,
      providerIdentifier: createUpdate.providerIdentifier,
      name: createUpdate.name,
      picture: createUpdate.picture,
      profile: createUpdate.profile,
      disabled: createUpdate.disabled,
      inBetweenSteps: createUpdate.inBetweenSteps,
      onboarding: onboarding === 'true',
      pages,
      ...(multiAdd ? { multiAdd: true, maxNew } : {}),
      ...(returnURL ? { returnURL } : {}),
      ...(extensionToken ? { extensionToken } : {}),
    };
  }

  // Capped per IP, since a save can ask the platform about many pages
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Post('/public/provider/:id/connect')
  async saveProviderPage(@Param('id') id: string, @Body() body: any) {
    if (
      !body.state ||
      (await ioRedis.get(`pageSelection:${body.state}`)) !== id
    ) {
      throw new HttpException('Invalid state', 400);
    }

    const organization = await ioRedis.get(`organization:${body.state}`);
    const org = organization
      ? await this._organizationService.getOrgById(organization)
      : null;
    if (!org || org.deletedAt) {
      throw new HttpException('Organization not found', 404);
    }

    if (Array.isArray(body.pages)) {
      if (await ioRedis.get(`singlePage:${body.state}`)) {
        throw new HttpException('Invalid request', 400);
      }
      return this._integrationService.saveProviderPages(
        org.id,
        id,
        body.pages,
        async () =>
          (
            await this._permissionsService.check(
              org.id,
              org.createdAt,
              'USER',
              [[AuthorizationActions.Create, Sections.CHANNEL]]
            )
          ).can(AuthorizationActions.Create, Sections.CHANNEL)
      );
    }

    return this._integrationService.saveProviderPage(org.id, id, body);
  }

  // The page of a connect link (POST /public/v1/integrations/connect), the
  // person who opens it may have no Postiz account
  @Get('/public/connect/:token')
  getConnectLink(@Param('token') token: string) {
    return this._integrationService.getConnectLink(token);
  }

  // Capped per IP, since every attempt asks the platform for a new auth URL
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Post('/public/connect/:token')
  async startConnectLink(
    @Param('token') token: string,
    @Req() req: Request,
    @Res({ passthrough: true }) response: Response
  ) {
    // There is no org on the request for @CheckPolicies, and the link can be
    // older than the last channel the plan allows (or come from the MCP)
    const org = await this._organizationService.getOrgById(
      await this._integrationService.getConnectLinkOrganization(token)
    );
    if (!org || org.deletedAt) {
      throw new HttpException(
        'This connection link expired, please ask for a new one',
        404
      );
    }

    const ability = await this._permissionsService.check(
      org.id,
      org.createdAt,
      'USER',
      [[AuthorizationActions.Create, Sections.CHANNEL]]
    );
    if (!ability.can(AuthorizationActions.Create, Sections.CHANNEL)) {
      throw new HttpException(
        'This Postiz workspace reached the channel limit of its plan, it has to be upgraded before another channel can be added',
        400
      );
    }

    return this._integrationService.startConnectLink(
      token,
      connectBrowser(req, response)
    );
  }

  @Post('/extension-refresh')
  async extensionRefreshCookies(
    @Body() body: { jwt: string; cookies: string }
  ) {
    let payload: any;
    try {
      payload = AuthService.verifyJWT(body.jwt);
    } catch {
      throw new HttpException('Invalid token', 401);
    }

    const { integrationId, organizationId, internalId, provider } = payload;
    if (
      !integrationId ||
      typeof integrationId !== 'string' ||
      !organizationId ||
      typeof organizationId !== 'string' ||
      !internalId ||
      typeof internalId !== 'string' ||
      !provider ||
      typeof provider !== 'string' ||
      'timeLimit' in payload || // team invite token
      'expires' in payload // password reset token
    ) {
      throw new HttpException('Invalid token payload', 400);
    }

    const integration = await this._integrationService.getIntegrationById(
      organizationId,
      integrationId
    );
    if (
      !integration ||
      integration.deletedAt ||
      integration.disabled ||
      integration.inBetweenSteps ||
      integration.refreshNeeded ||
      integration.internalId !== internalId ||
      integration.providerIdentifier !== provider
    ) {
      throw new HttpException('Integration not found', 404);
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegration(provider);
    if (!integrationProvider?.isChromeExtension) {
      throw new HttpException('Not a Chrome extension integration', 400);
    }

    const authResult = await integrationProvider.authenticate({
      code: body.cookies,
      codeVerifier: '',
    });

    if (typeof authResult === 'string') {
      throw new HttpException(authResult, 400);
    }

    if (String(authResult.id) !== String(integration.internalId)) {
      await this._integrationService.refreshNeeded(
        organizationId,
        integrationId,
        integration.token
      );
      return { success: false, reason: 'account_mismatch' };
    }

    const saved = await this._integrationService.createOrUpdateIntegration(
      undefined,
      false,
      organizationId,
      integration.name,
      undefined,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      authResult.accessToken,
      '',
      authResult.expiresIn,
      undefined,
      false,
      undefined,
      undefined,
      // stored encrypted like connectSocialMedia does, never signed: the
      // cookies JSON comes from the request
      AuthService.fixedEncryption(
        Buffer.from(body.cookies, 'base64').toString()
      ),
      undefined,
      integration.rootInternalId ?? null,
      { id: integration.id, token: integration.token }
    );
    if (!saved) {
      throw new HttpException('Channel changed during refresh', 409);
    }

    return { success: true };
  }
}
