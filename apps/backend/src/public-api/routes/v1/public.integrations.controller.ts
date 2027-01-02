import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { streamUploadOptions } from '@gitroom/nestjs-libraries/upload/multer.stream.engine';
import { omit } from 'lodash';
import { ApiTags } from '@nestjs/swagger';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { GetIncludeDeletedFromRequest } from '@gitroom/nestjs-libraries/user/include.deleted.from.request';
import { GetOAuthUserIdFromRequest } from '@gitroom/nestjs-libraries/user/oauth.user.id.from.request';
import { Organization } from '@prisma/client';
import { State } from '@prisma/client';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { FileInterceptor } from '@nestjs/platform-express';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import { ChangePostStatusDto } from '@gitroom/nestjs-libraries/dtos/posts/change.post.status.dto';
import { UpdatePostSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/update.post.settings.dto';
import { UpdatePostAttachmentsDto } from '@gitroom/nestjs-libraries/dtos/posts/update.post.attachments.dto';
import { UpdatePostDateDto } from '@gitroom/nestjs-libraries/dtos/posts/update.post.date.dto';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { VideoDto } from '@gitroom/nestjs-libraries/dtos/videos/video.dto';
import { VideoFunctionDto } from '@gitroom/nestjs-libraries/dtos/videos/video.function.dto';
import { UploadDto } from '@gitroom/nestjs-libraries/dtos/media/upload.dto';
import { GetMediaDto } from '@gitroom/nestjs-libraries/dtos/media/get.media.dto';
import { ClippingDto } from '@gitroom/nestjs-libraries/dtos/clipping/clipping.dto';
import { ConnectLinkDto } from '@gitroom/nestjs-libraries/dtos/integrations/connect.link.dto';
import { ClippingService } from '@gitroom/nestjs-libraries/database/prisma/clipping/clipping.service';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { GetNotificationsDto } from '@gitroom/nestjs-libraries/dtos/notifications/get.notifications.dto';
import * as Sentry from '@sentry/nestjs';
import {
  socialIntegrationList,
  IntegrationManager,
} from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { getValidationSchemas } from '@gitroom/nestjs-libraries/chat/validation.schemas.helper';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  PostValidationException,
  PostValidationExceptionFilter,
} from '@gitroom/backend/api/routes/posts.validation.exception';
import { PublicV1AuthErrorFilter } from '@gitroom/nestjs-libraries/services/public-v1-auth-error.filter';
import { SubscriptionExceptionFilter } from '@gitroom/backend/services/auth/permissions/subscription.exception';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import { SuperAdminGuard } from '@gitroom/backend/services/auth/super.admin.guard';
import { timer } from '@gitroom/helpers/utils/timer';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  RequiresOrgWideToken,
  RequiresTokenPermission,
  ScopeGuard,
} from '@gitroom/backend/services/auth/permissions/scope.guard';
import { getAllowedIntegrationIds } from '@gitroom/backend/services/auth/token-scopes';
import { Request } from 'express';
import {
  buildAuthHttpException,
  buildIntegrationAuthHealth,
  enrichPostErrorField,
} from '@gitroom/nestjs-libraries/integrations/postiz-auth-contract';

import { AdminStatsService } from '@gitroom/nestjs-libraries/database/prisma/admin-stats/admin-stats.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { GetOrgActivityDto } from '@gitroom/nestjs-libraries/dtos/analytics/get.org.activity.dto';
import { ResetCreditsDto } from '@gitroom/nestjs-libraries/dtos/billing/reset.credits.dto';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import dayjs from 'dayjs';

const LOCAL_RETURN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function allowedReturnHosts() {
  return new Set(
    (process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS || '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean)
  );
}

function validatePublicReturnUrl(returnUrl?: string, returnState?: string) {
  if (!returnUrl) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(returnUrl);
  } catch {
    throw new HttpException({ msg: 'Invalid return_url' }, 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new HttpException({ msg: 'Invalid return_url protocol' }, 400);
  }
  if (parsed.username || parsed.password) {
    throw new HttpException({ msg: 'Invalid return_url' }, 400);
  }
  const hostname = parsed.hostname.toLowerCase();
  const allowed = allowedReturnHosts();
  if (!LOCAL_RETURN_HOSTS.has(hostname) && !allowed.has(hostname)) {
    throw new HttpException({ msg: 'return_url host not allowed' }, 400);
  }
  if (returnState && !parsed.searchParams.has('state')) {
    parsed.searchParams.set('state', returnState);
  }
  return parsed.toString();
}
@ApiTags('Public API')
@Controller('/public/v1')
@UseGuards(ScopeGuard)
// Nest tries the filters in reverse order. Preserve the specialized errors,
// and only apply Juston's public auth response format to this controller.
@UseFilters(
  new PublicV1AuthErrorFilter(),
  new SubscriptionExceptionFilter(),
  new PostValidationExceptionFilter()
)
export class PublicIntegrationsController {
  constructor(
    private _integrationService: IntegrationService,
    private _postsService: PostsService,
    private _mediaService: MediaService,
    private _notificationService: NotificationService,
    private _integrationManager: IntegrationManager,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _usersService: UsersService,
    private _adminStatsService: AdminStatsService,
    private _organizationService: OrganizationService,
    private _clippingService: ClippingService,
    private _subscriptionService: SubscriptionService
  ) {}

  @Post('/upload')
  @RequiresTokenPermission('write')
  @UseInterceptors(FileInterceptor('file', streamUploadOptions()))
  async uploadSimple(
    @GetOrgFromRequest() org: Organization,
    @UploadedFile('file') file: Express.Multer.File,
    @Body('adjust') adjust: string = 'false'
  ) {
    Sentry.metrics.count('public_api-request', 1);
    if (!file) {
      throw new HttpException({ msg: 'No file provided' }, 400);
    }

    if (adjust === 'true') {
      return this._mediaService.saveUploadedFile(
        org.id,
        file.filename,
        file.path
      );
    }

    return this._mediaService.saveFile(org.id, file.filename, file.path);
  }

  @Post('/upload-from-url')
  @RequiresTokenPermission('write')
  async uploadsFromUrl(
    @GetOrgFromRequest() org: Organization,
    @Body() body: UploadDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    try {
      return await this._mediaService.uploadFromUrl(
        org.id,
        body.url,
        body.adjust
      );
    } catch (err) {
      // Validation failures keep this route's { msg } error shape
      if (err instanceof BadRequestException) {
        throw new HttpException({ msg: err.message }, 400);
      }
      throw err;
    }
  }

  @Get('/find-slot/:id')
  @RequiresTokenPermission('read')
  async findSlotIntegration(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return {
      date: await this._postsService.findFreeDateTime(
        org.id,
        id,
        getAllowedIntegrationIds(req)
      ),
    };
  }

  @Get('/posts')
  @RequiresTokenPermission('read')
  async getPosts(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetPostsDto,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.getPostsPage(
      org.id,
      query,
      100,
      undefined,
      getAllowedIntegrationIds(req)
    );
  }

  @Post('/posts')
  @RequiresTokenPermission('write')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  async createPost(
    @GetOrgFromRequest() org: Organization,
    @Body() rawBody: any,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const body = await this._postsService.mapTypeToPost(
      {
        ...rawBody,
        // a date per channel is a dashboard feature, the public API keeps one
        // date for the whole request. Automations are not part of the public
        // API yet.
        posts: Array.isArray(rawBody?.posts)
          ? rawBody.posts.map((post: any) => omit(post, 'date', 'automationId'))
          : rawBody?.posts,
      },
      org.id,
      rawBody?.type === 'draft',
      getAllowedIntegrationIds(req)
    );
    body.type = rawBody?.type;

    try {
      if (
        process.env.RESTRICT_UPLOAD_DOMAINS &&
        body.posts.some((p) =>
          p.value.some((a) =>
            a.image.some(
              (i) => i.path.indexOf(process.env.RESTRICT_UPLOAD_DOMAINS!) === -1
            )
          )
        )
      ) {
        throw new HttpException(
          {
            msg: `All media must be uploaded through our upload API route and contain the domain: ${process.env.RESTRICT_UPLOAD_DOMAINS}`,
          },
          400
        );
      }

      // Server-side validation - same rules as the dashboard, surfaced as a
      // readable 400 (see PostValidationExceptionFilter).
      const validation = await this._postsService.validatePosts(
        org.id,
        body.posts
      );

      const fail = (item: (typeof validation)[number], error: string) => {
        throw new PostValidationException({
          provider: item.identifier,
          name: item.name,
          error,
        });
      };

      for (const item of validation) {
        if (item.emptyContent) {
          fail(
            item,
            'Your post should have at least one character or one image.'
          );
        }
      }

      if (body.type !== 'draft') {
        for (const item of validation) {
          if (!item.valid) {
            fail(item, item.settingsError || 'Please fix your settings');
          }
          if (item.errors !== true) {
            fail(item, item.errors as string);
          }
          if (item.tooLong) {
            fail(item, 'post is too long, please fix it');
          }
        }
      }

      const allowedCreationMethods = ['CLI', 'API'] as const;
      const creationMethod = allowedCreationMethods.includes(
        rawBody.creationMethod
      )
        ? (rawBody.creationMethod as 'CLI' | 'API')
        : 'API';

      return await this._postsService.createPost(
        org.id,
        body,
        creationMethod,
        getAllowedIntegrationIds(req)
      );
    } catch (err: any) {
      if (err instanceof PostValidationException) {
        throw err;
      }

      const message =
        err?.response?.message ||
        err?.response?.msg ||
        err?.message ||
        (typeof err?.getResponse === 'function'
          ? String(err.getResponse())
          : 'Schedule failed');
      const status = err?.status || err?.getStatus?.() || 400;
      const integrationId = body?.posts?.[0]?.integration?.id;
      throw buildAuthHttpException(String(message), status, integrationId);
    }
  }

  @Delete('/posts/:id')
  @RequiresTokenPermission('write')
  async deletePost(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const allowedIds = getAllowedIntegrationIds(req);
    const getPostById = await this._postsService.getPost(
      org.id,
      id,
      false,
      allowedIds
    );
    return this._postsService.deletePost(org.id, getPostById.group, allowedIds);
  }

  @Delete('/posts/group/:group')
  @RequiresTokenPermission('write')
  deletePostByGroup(
    @GetOrgFromRequest() org: Organization,
    @Param('group') group: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.deletePost(
      org.id,
      group,
      getAllowedIntegrationIds(req)
    );
  }

  @Get('/is-connected')
  @RequiresTokenPermission('read')
  async getActiveIntegrations(@GetOrgFromRequest() org: Organization) {
    Sentry.metrics.count('public_api-request', 1);
    return { connected: true };
  }

  @Get('/media')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  async getMedia(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetMediaDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const { pages, results } = await this._mediaService.getMedia(
      org.id,
      query.page,
      query.search
    );

    return {
      pages,
      results: results.map((p) => ({
        id: p.id,
        name: p.name,
        originalName: p.originalName,
        path: p.path,
        createdAt: p.createdAt,
      })),
    };
  }

  @Get('/media/:id/status')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  async getMediaStatus(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._mediaService.getMediaUploadStatus(org.id, id);
  }

  // `user` is only known for OAuth app tokens; an API key belongs to the
  // whole organization
  @Get('/me')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  async getMe(
    @GetOrgFromRequest() org: Organization,
    @GetOAuthUserIdFromRequest() userId?: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const user = userId ? await this._usersService.getPersonal(userId) : null;

    return {
      organization: { id: org.id, name: org.name },
      user: user
        ? { id: user.id, name: user.name, picture: user.picture?.path || null }
        : null,
    };
  }

  @Get('/groups')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  async listGroups(@GetOrgFromRequest() org: Organization) {
    Sentry.metrics.count('public_api-request', 1);
    return (await this._integrationService.customers(org.id)).map(
      (customer) => ({
        id: customer.id,
        name: customer.name,
      })
    );
  }

  @Get('/integrations')
  @RequiresTokenPermission('read')
  async listIntegration(
    @GetOrgFromRequest() org: Organization,
    @Query('group') group: string | undefined,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return (
      await this._integrationService.getIntegrationsList(
        org.id,
        getAllowedIntegrationIds(req)
      )
    )
      .filter((integration) => !group || integration.customer?.id === group)
      .map((integration) => ({
        id: integration.id,
        name: integration.customName || integration.name,
        identifier: integration.providerIdentifier,
        picture: integration.picture,
        disabled: integration.disabled,
        refreshNeeded: integration.refreshNeeded,
        profile: integration.profile,
        reconnectSuggested:
          this._integrationService.reconnectSuggested(integration),
        customer: integration.customer
          ? {
              id: integration.customer.id,
              name: integration.customer.name,
            }
          : undefined,
      }));
  }

  @Get('/integrations/health')
  @RequiresTokenPermission('read')
  async listIntegrationHealth(
    @GetOrgFromRequest() org: Organization,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const integrations =
      await this._integrationService.getIntegrationHealthList(
        org.id,
        getAllowedIntegrationIds(req)
      );

    return {
      integrations: integrations.map((integration) => ({
        id: integration.id,
        name: integration.name,
        provider: integration.providerIdentifier,
        internalId: integration.internalId,
        profile: integration.profile,
        picture: integration.picture,
        disabled: integration.disabled,
        customer: integration.customer,
        auth: buildIntegrationAuthHealth({
          id: integration.id,
          providerIdentifier: integration.providerIdentifier,
          token: integration.token,
          refreshNeeded: integration.refreshNeeded,
          inBetweenSteps: integration.inBetweenSteps,
          disabled: integration.disabled,
          tokenExpiration: integration.tokenExpiration,
          updatedAt: integration.updatedAt,
        }),
      })),
    };
  }

  @Get('/posts/status')
  @RequiresTokenPermission('read')
  async getPostsStatus(
    @GetOrgFromRequest() org: Organization,
    @Query('ids') ids: string,
    @Req() req: Request
  ) {
    return this.getInternalPostsStatus(org, ids, req);
  }

  @Get('/internal/posts/status')
  @RequiresTokenPermission('read')
  async getInternalPostsStatus(
    @GetOrgFromRequest() org: Organization,
    @Query('ids') ids: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const postIds = (ids || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);

    const posts = await this._postsService.getInternalPostsByIds(
      org.id,
      postIds,
      getAllowedIntegrationIds(req)
    );

    return {
      posts: posts.map((post) => ({
        ...post,
        error: enrichPostErrorField(
          typeof post.error === 'string' ? post.error : null,
          post.integrationId
        ),
      })),
    };
  }

  @Get('/posts/by-integration-window')
  @RequiresTokenPermission('read')
  async getPostsByIntegrationWindow(
    @GetOrgFromRequest() org: Organization,
    @Query('integrationIds') integrationIds: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('states') states: string,
    @Query('limit') limit: string,
    @Req() req: Request
  ) {
    return this.getInternalPostsByIntegrationWindow(
      org,
      integrationIds,
      startDate,
      endDate,
      states,
      limit,
      req
    );
  }

  @Get('/internal/posts/by-integration-window')
  @RequiresTokenPermission('read')
  async getInternalPostsByIntegrationWindow(
    @GetOrgFromRequest() org: Organization,
    @Query('integrationIds') integrationIds: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('states') states: string,
    @Query('limit') limit: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const parsedIntegrationIds = (integrationIds || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const parsedStates = (states || '')
      .split(',')
      .map((state) => state.trim())
      .filter(Boolean) as State[];
    const parsedLimit = limit ? +limit : undefined;

    return {
      posts: await this._postsService.getInternalPostsByIntegrationWindow(
        org.id,
        parsedIntegrationIds,
        {
          startDate,
          endDate,
          states: parsedStates,
          limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
        },
        getAllowedIntegrationIds(req)
      ),
    };
  }

  @Get('/posts/history')
  @RequiresTokenPermission('read')
  async getPostsHistory(
    @GetOrgFromRequest() org: Organization,
    @Query('integrationIds') integrationIds: string,
    @Query('since') since: string,
    @Query('until') until: string,
    @Query('limit') limit: string,
    @Req() req: Request
  ) {
    return this.getInternalPostsHistory(
      org,
      integrationIds,
      since,
      until,
      limit,
      req
    );
  }

  @Get('/internal/posts/history')
  @RequiresTokenPermission('read')
  async getInternalPostsHistory(
    @GetOrgFromRequest() org: Organization,
    @Query('integrationIds') integrationIds: string,
    @Query('since') since: string,
    @Query('until') until: string,
    @Query('limit') limit: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const parsedIntegrationIds = (integrationIds || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const parsedLimit = limit ? +limit : 1000;

    return {
      posts: await this._postsService.getInternalPostsByIntegrationWindow(
        org.id,
        parsedIntegrationIds,
        {
          startDate: since,
          endDate: until,
          states: ['PUBLISHED'],
          limit:
            Number.isFinite(parsedLimit) && parsedLimit > 0
              ? Math.min(parsedLimit, 5000)
              : 1000,
        },
        getAllowedIntegrationIds(req)
      ),
    };
  }

  @Get('/social/:integration')
  @RequiresTokenPermission('write')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  async getIntegrationUrl(
    @Param('integration') integration: string,
    @Query('refresh') refresh: string,
    @Query('return_url') returnUrl: string,
    @Query('state') returnState: string,
    @GetOrgFromRequest() org: Organization,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const allowedIds = getAllowedIntegrationIds(req);
    if (!refresh && allowedIds !== undefined) {
      throw new HttpException(
        { msg: 'Integration-restricted tokens cannot create connections' },
        403
      );
    }
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new HttpException({ msg: 'Integration not allowed' }, 400);
    }

    // A provider migrated via MIGRATE_PROVIDERS reconnects through its target
    // provider's OAuth: the callback lands on the target and the channel is
    // migrated in place (see migrateIntegration).
    const migrateTo =
      refresh && allowedIds === undefined
        ? this._integrationManager.getMigrationTarget(integration)
        : undefined;

    const integrationProvider = this._integrationManager.getSocialIntegration(
      migrateTo || integration
    );

    if (integrationProvider.externalUrl) {
      throw new HttpException(
        {
          msg: 'This integration requires an external URL and is not supported via the public API',
        },
        400
      );
    }

    const validatedReturnUrl = validatePublicReturnUrl(returnUrl, returnState);

    let refreshInternalId = '';
    if (refresh) {
      const refreshIntegration =
        await this._integrationService.getIntegrationById(
          org.id,
          refresh,
          allowedIds
        );
      if (!refreshIntegration?.internalId || refreshIntegration.deletedAt) {
        throw new HttpException({ msg: 'Integration not found' }, 404);
      }
      if (refreshIntegration.providerIdentifier !== integration) {
        throw new HttpException(
          { msg: 'Integration provider does not match reconnect provider' },
          400
        );
      }
      // The OAuth callback compares the provider account id with this value.
      // Public API consumers know Postiz's row id, while the callback expects
      // the provider-facing internalId used by Postiz's own reconnect UI.
      refreshInternalId = refreshIntegration.internalId;
    }

    try {
      const { codeVerifier, state, url } =
        await integrationProvider.generateAuthUrl();

      if (refreshInternalId) {
        await ioRedis.set(`refresh:${state}`, refreshInternalId, 'EX', 3600);
        if (allowedIds !== undefined) {
          // Outlive the verifier so expiry cannot downgrade a restricted
          // reconnect to an unrestricted create near the end of the hour.
          await ioRedis.set(`refreshRow:${state}`, refresh, 'EX', 3660);
        }
      }

      if (validatedReturnUrl) {
        await ioRedis.set(`redirect:${state}`, validatedReturnUrl, 'EX', 3600);
      }

      await ioRedis.set(`organization:${state}`, org.id, 'EX', 3600);
      await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 3600);
      await ioRedis.set(
        `provider:${state}`,
        integrationProvider.identifier,
        'EX',
        3600
      );

      return { url };
    } catch (err) {
      throw new HttpException({ msg: 'Failed to generate auth URL' }, 500);
    }
  }

  // Unlike /social/:integration, the URL is a Postiz page: the person reads
  // what connecting the channel means before they are sent to the platform.
  // The channel limit is checked again when they continue from that page
  @Post('/integrations/connect')
  @RequiresTokenPermission('write')
  @RequiresOrgWideToken()
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.CHANNEL],
    [AuthorizationActions.Create, Sections.ADMIN]
  )
  async createConnectLink(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ConnectLinkDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const redirectUrl = validatePublicReturnUrl(body.redirectUrl);
    try {
      return await this._integrationService.createConnectLink(
        org.id,
        body.integration,
        redirectUrl,
        body.allowMultiple
      );
    } catch (err) {
      // Refused integrations keep this route's { msg } error shape
      if (err instanceof HttpException) {
        throw new HttpException({ msg: err.message }, err.getStatus());
      }
      throw err;
    }
  }

  @Get('/users')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  @UseGuards(SuperAdminGuard)
  async listUsers(
    @GetOrgFromRequest() org: Organization,
    @Query('name') name: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const term = name?.trim();

    if (!term) {
      throw new HttpException({ msg: 'A search term is required' }, 400);
    }

    return this._usersService.getImpersonateUser(term);
  }

  @Get('/debug/posts/:id')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  @UseGuards(SuperAdminGuard)
  async getPostTimeline(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const timeline = await this._postsService.getPostTimeline(id, org.id);

    if (!timeline) {
      throw new HttpException({ msg: 'Post not found' }, 404);
    }

    return timeline;
  }

  @Get('/debug/account')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  @UseGuards(SuperAdminGuard)
  async getAccountOverview(@GetOrgFromRequest() org: Organization) {
    Sentry.metrics.count('public_api-request', 1);
    const account = await this._organizationService.getAccountOverview(org.id);

    if (!account) {
      throw new HttpException({ msg: 'Organization not found' }, 404);
    }

    return account;
  }

  @Get('/debug/channels')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  @UseGuards(SuperAdminGuard)
  async getChannelHealth(
    @GetOrgFromRequest() org: Organization,
    @GetIncludeDeletedFromRequest() includeDeleted: boolean
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._integrationService.getChannelHealth(org.id, includeDeleted);
  }

  @Get('/debug/activity')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  @UseGuards(SuperAdminGuard)
  async getOrgActivity(
    @GetOrgFromRequest() org: Organization,
    @GetIncludeDeletedFromRequest() includeDeleted: boolean,
    @Query() query: GetOrgActivityDto
  ) {
    Sentry.metrics.count('public_api-request', 1);

    const from = query.from ? dayjs(query.from) : dayjs().subtract(30, 'day');
    const to = query.to ? dayjs(query.to) : dayjs();

    return this._adminStatsService.getOrgActivity({
      organizationId: org.id,
      from: from.startOf('day').toDate(),
      to: to.endOf('day').toDate(),
      includeDeleted,
    });
  }

  @Post('/credits/reset')
  @RequiresTokenPermission('write')
  @RequiresOrgWideToken()
  @UseGuards(SuperAdminGuard)
  async resetCredits(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ResetCreditsDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const reset = await this._subscriptionService.resetCredits(
      org.id,
      body.type
    );

    if (!reset) {
      throw new HttpException({ msg: 'No subscription found' }, 404);
    }

    return reset;
  }

  @Get('/notifications')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  async getNotifications(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetNotificationsDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._notificationService.getNotificationsPaginated(
      org.id,
      query.page ?? 0
    );
  }

  @Post('/generate-video')
  @RequiresTokenPermission('write')
  @RequiresOrgWideToken()
  generateVideo(
    @GetOrgFromRequest() org: Organization,
    @Body() body: VideoDto
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._mediaService.generateVideo(org, body);
  }

  @Post('/video/function')
  @RequiresTokenPermission('write')
  @RequiresOrgWideToken()
  videoFunction(@Body() body: VideoFunctionDto) {
    Sentry.metrics.count('public_api-request', 1);
    return this._mediaService.videoFunction(
      body.identifier,
      body.functionName,
      body.params
    );
  }

  private requireClipping() {
    if (process.env.ENABLE_CLIPPING !== 'true') {
      throw new HttpException({ msg: 'Clipping is disabled' }, 404);
    }
  }

  @Post('/clipping')
  @RequiresTokenPermission('write')
  @RequiresOrgWideToken()
  startClipping(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ClippingDto
  ) {
    this.requireClipping();
    Sentry.metrics.count('public_api-request', 1);
    return this._clippingService.startClipping(org, body);
  }

  @Get('/clipping')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  getClippings(
    @GetOrgFromRequest() org: Organization,
    @Query('page') page: number
  ) {
    this.requireClipping();
    Sentry.metrics.count('public_api-request', 1);
    return this._clippingService.getClippings(org.id, page);
  }

  @Get('/clipping/:id')
  @RequiresTokenPermission('read')
  @RequiresOrgWideToken()
  getClipping(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    this.requireClipping();
    Sentry.metrics.count('public_api-request', 1);
    return this._clippingService.getClipping(org.id, id);
  }

  @Delete('/integrations/:id')
  @RequiresTokenPermission('write')
  async deleteChannel(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const allowedIds = getAllowedIntegrationIds(req);
    const isTherePosts = await this._integrationService.getPostsForChannel(
      org.id,
      id,
      allowedIds
    );
    if (isTherePosts.length) {
      for (const post of isTherePosts) {
        this._postsService
          .deletePost(org.id, post.group, allowedIds)
          .catch(() => {});
      }
    }

    return this._integrationService.deleteChannel(org.id, id, allowedIds);
  }

  @Get('/integration-settings/:id')
  @RequiresTokenPermission('read')
  async getIntegrationSettings(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const loadIntegration = await this._integrationService.getIntegrationById(
      org.id,
      id,
      getAllowedIntegrationIds(req)
    );

    if (!loadIntegration || loadIntegration.deletedAt) {
      throw new HttpException({ msg: 'Integration not found' }, 404);
    }

    const verified =
      JSON.parse(loadIntegration.additionalSettings || '[]')?.find(
        (p: any) => p?.title === 'Verified'
      )?.value || false;

    const integration = socialIntegrationList.find(
      (p) => p.identifier === loadIntegration.providerIdentifier
    )!;

    if (!integration) {
      return {
        output: { rules: '', maxLength: 0, settings: {}, tools: [] as any[] },
      };
    }

    const maxLength = integration.maxLength(verified);
    const schemas = !integration.dto
      ? false
      : getValidationSchemas()[integration.dto.name];
    const tools = this._integrationManager.getAllTools();
    const rules = this._integrationManager.getAllRulesDescription();

    return {
      output: {
        rules: rules[integration.identifier],
        maxLength,
        settings: !schemas ? 'No additional settings required' : schemas,
        tools: tools[integration.identifier],
      },
    };
  }

  @Get('/posts/:id/missing')
  @RequiresTokenPermission('read')
  async getMissingContent(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.getMissingContent(
      org.id,
      id,
      false,
      getAllowedIntegrationIds(req)
    );
  }

  @Put('/posts/:id/settings')
  @RequiresTokenPermission('write')
  async updatePostSettings(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdatePostSettingsDto,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.updatePostSettings(
      org.id,
      id,
      body.settings,
      'API',
      getAllowedIntegrationIds(req)
    );
  }

  @Put('/posts/:id/attachments')
  @RequiresTokenPermission('write')
  async updatePostAttachments(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdatePostAttachmentsDto,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.updatePostAttachments(
      org.id,
      id,
      body.attachments,
      'API',
      getAllowedIntegrationIds(req)
    );
  }

  @Put('/posts/:id/date')
  @RequiresTokenPermission('write')
  async updatePostDate(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdatePostDateDto,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.updatePostDate(
      org.id,
      id,
      body.date,
      body.timezone,
      getAllowedIntegrationIds(req)
    );
  }

  @Put('/posts/:id/status')
  @RequiresTokenPermission('write')
  async changePostStatus(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: ChangePostStatusDto,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._postsService.changePostStatus(
      org.id,
      id,
      body.status,
      getAllowedIntegrationIds(req)
    );
  }

  @Put('/posts/:id/release-id')
  @RequiresTokenPermission('write')
  async updateReleaseId(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body('releaseId') releaseId: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    await this._postsService.getPost(
      org.id,
      id,
      false,
      getAllowedIntegrationIds(req)
    );
    const { batchId, ...post } = await this._postsService.updateReleaseId(
      org.id,
      id,
      releaseId
    );
    return post;
  }

  @Get('/analytics/:integration')
  @RequiresTokenPermission('read')
  async getAnalytics(
    @GetOrgFromRequest() org: Organization,
    @Param('integration') integration: string,
    @Query('date') date: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    return this._integrationService.checkAnalytics(
      org,
      integration,
      date,
      false,
      getAllowedIntegrationIds(req)
    );
  }

  @Get('/analytics/post/:postId')
  @RequiresTokenPermission('read')
  async getPostAnalytics(
    @GetOrgFromRequest() org: Organization,
    @Param('postId') postId: string,
    @Query('date') date: string,
    @Query('includeStatus') includeStatus: string,
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    if (includeStatus === 'true') {
      return this._postsService.getPostAnalyticsReport(
        org.id,
        postId,
        +date,
        getAllowedIntegrationIds(req as any)
      );
    }
    return this._postsService.checkPostAnalytics(
      org.id,
      postId,
      +date,
      false,
      getAllowedIntegrationIds(req)
    );
  }

  @Post('/integration-trigger/:id')
  @RequiresTokenPermission('read')
  async triggerIntegrationTool(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { methodName: string; data: Record<string, string> },
    @Req() req: Request
  ) {
    Sentry.metrics.count('public_api-request', 1);
    const getIntegration = await this._integrationService.getIntegrationById(
      org.id,
      id,
      getAllowedIntegrationIds(req)
    );

    if (!getIntegration || getIntegration.deletedAt) {
      throw new HttpException({ msg: 'Integration not found' }, 404);
    }

    const integrationProvider = socialIntegrationList.find(
      (p) => p.identifier === getIntegration.providerIdentifier
    )!;

    if (!integrationProvider) {
      throw new HttpException({ msg: 'Integration provider not found' }, 404);
    }

    const tools = this._integrationManager.getAllTools();
    if (
      // @ts-ignore
      !tools[integrationProvider.identifier]?.some(
        (p: any) => p.methodName === body.methodName
      ) ||
      // @ts-ignore
      !integrationProvider[body.methodName]
    ) {
      throw new HttpException({ msg: 'Tool not found' }, 404);
    }

    if (
      this._integrationService.pageNeverSelected(
        getIntegration,
        integrationProvider
      )
    ) {
      throw new HttpException(
        {
          msg: 'The connection of this channel was not finished. Please finish connecting it and select the page or account to post to, then try again.',
        },
        400
      );
    }

    let refreshed = false;
    while (true) {
      try {
        // @ts-ignore
        const result = await integrationProvider[body.methodName](
          getIntegration.token,
          body.data || {},
          getIntegration.internalId,
          getIntegration
        );

        return { output: result };
      } catch (err) {
        if (err instanceof RefreshToken) {
          const data =
            !refreshed &&
            (await this._refreshIntegrationService.refresh(
              getIntegration,
              err.message
            ));
          if (!data || !data.accessToken) {
            throw buildAuthHttpException(
              'Channel access token expired. Please reconnect the channel.',
              401,
              id
            );
          }

          refreshed = true;
          getIntegration.token = data.accessToken;
          getIntegration.refreshToken =
            data.refreshToken || getIntegration.refreshToken;
          if (integrationProvider.refreshWait) {
            await timer(10000);
          }
          continue;
        }
        const status = (err as { status?: unknown })?.status;
        console.error('Public API integration-trigger failed:', {
          integration: getIntegration.id,
          provider: integrationProvider.identifier,
          methodName: body.methodName,
          // Provider payloads and error messages can include credentials.
          error: err instanceof Error ? err.name : 'UnknownError',
          status: typeof status === 'number' ? status : undefined,
        });
        throw new HttpException({ msg: 'Unexpected error' }, 500);
      }
    }
  }
}
