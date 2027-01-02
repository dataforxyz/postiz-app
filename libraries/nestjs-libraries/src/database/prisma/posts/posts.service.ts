import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { PostsRepository } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.repository';
import { CreatePostDto } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';
import { MediaDto } from '@gitroom/nestjs-libraries/dtos/media/media.dto';
import dayjs from 'dayjs';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import {
  Integration,
  Post,
  Media,
  From,
  CreationMethod,
  State,
} from '@prisma/client';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.list.dto';
import { SearchPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/search.posts.dto';
import { groupBy, shuffle, uniqBy } from 'lodash';
import { v4 as uuidv4 } from 'uuid';
import { CreateGeneratedPostsDto } from '@gitroom/nestjs-libraries/dtos/generator/create.generated.posts.dto';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { ShortLinkService } from '@gitroom/nestjs-libraries/short-linking/short.link.service';
import { CreateTagDto } from '@gitroom/nestjs-libraries/dtos/posts/create.tag.dto';
import {
  minifyPostsList,
  minifyPosts,
} from '@gitroom/helpers/utils/posts.list.minify';
import { getSsrfSafeAxios } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import sharp from 'sharp';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { Readable } from 'stream';
import { resolve, sep } from 'path';
import { OpenaiService } from '@gitroom/nestjs-libraries/openai/openai.service';
dayjs.extend(utc);
dayjs.extend(timezone);
import * as Sentry from '@sentry/nestjs';
import { TemporalService } from 'nestjs-temporal-core';
import { TypedSearchAttributes } from '@temporalio/common';
import {
  organizationId,
  postId as postIdSearchParam,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import {
  AnalyticsData,
  AuthTokenDetails,
  PostAnalyticsReport,
  PostAnalyticsStatus,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { timer } from '@gitroom/helpers/utils/timer';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  fetchLinkPreview,
  LinkPreview,
} from '@gitroom/nestjs-libraries/openai/extract.content.service';
import {
  Disconnect,
  PostAnalyticsError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { isTemporaryAnswer } from '@gitroom/nestjs-libraries/integrations/token.refresh.errors';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { firstLink, stripLinks } from '@gitroom/helpers/utils/strip.links';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { postContentPlainText } from '@gitroom/helpers/utils/sanitize.post.content';
import { CreatePublicCommentDto } from '@gitroom/nestjs-libraries/dtos/comments/add.comment.dto';
import { countLength } from '@gitroom/helpers/utils/count.length';
import { AutomationService } from '@gitroom/nestjs-libraries/database/prisma/automations/automation.service';

type PostWithConditionals = Post & {
  integration?: Integration;
  childrenPost: Post[];
};

const isIntegrationAllowed = (
  allowedIntegrationIds: string[] | undefined,
  integrationId?: string | null
) =>
  !allowedIntegrationIds?.length ||
  (!!integrationId && allowedIntegrationIds.includes(integrationId));

@Injectable()
export class PostsService {
  private readonly logger = new Logger(PostsService.name);
  private storage = UploadFactory.createStorage();
  constructor(
    private _postRepository: PostsRepository,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _mediaService: MediaService,
    private _shortLinkService: ShortLinkService,
    private _openaiService: OpenaiService,
    private _temporalService: TemporalService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _automationService: AutomationService,
    private _organizationService: OrganizationService
  ) {}

  searchForMissingThreeHoursPosts() {
    return this._postRepository.searchForMissingThreeHoursPosts();
  }

  getPostState(id: string) {
    return this._postRepository.getPostState(id);
  }

  updatePost(id: string, postId: string, releaseURL: string) {
    return this._postRepository.updatePost(id, postId, releaseURL);
  }

  updatePublishedReleaseIfMatching(
    id: string,
    expectedReleaseId: string,
    releaseId: string,
    releaseURL: string,
    publication: Pick<
      Post,
      'organizationId' | 'integrationId' | 'releaseURL' | 'publishedAt'
    >
  ) {
    return this._postRepository.updatePublishedReleaseIfMatching(
      id,
      expectedReleaseId,
      releaseId,
      releaseURL,
      publication
    );
  }

  // true when no other post of the channel has a note yet: checked before
  // saving, so two posts noted at once both count as first rather than none
  async setNote(id: string, note: string) {
    const first = !(await this._postRepository.channelHasOtherNote(id));
    await this._postRepository.setNote(id, note);
    return first;
  }

  updateResolvedRelease(
    id: string,
    orgId: string,
    releaseId: string,
    releaseURL: string
  ) {
    return this._postRepository.updateResolvedRelease(
      id,
      orgId,
      releaseId,
      releaseURL
    );
  }

  async getMissingContent(
    orgId: string,
    postId: string,
    forceRefresh = false,
    allowedIntegrationIds?: string[],
    failedToken?: string,
    cause = ''
  ): Promise<{ id: string; url: string }[]> {
    const post = await this._postRepository.getPostById(
      postId,
      orgId,
      allowedIntegrationIds
    );
    if (!post || post.releaseId !== 'missing') {
      return [];
    }

    if (!isIntegrationAllowed(allowedIntegrationIds, post.integrationId)) {
      return [];
    }

    const getIntegration = post.integration;
    if (
      !getIntegration ||
      getIntegration.deletedAt ||
      getIntegration.disabled ||
      getIntegration.inBetweenSteps ||
      getIntegration.refreshNeeded
    ) {
      return [];
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    if (!integrationProvider?.missing) {
      return [];
    }

    const canProactivelyRefresh =
      integrationProvider.supportsTokenRefresh !== false &&
      !integrationProvider.noRefreshBeforeCall;
    const tokenAlreadyRotated =
      failedToken !== undefined && getIntegration.token !== failedToken;

    if (
      !tokenAlreadyRotated &&
      (forceRefresh ||
        (canProactivelyRefresh &&
          Boolean(getIntegration.tokenExpiration) &&
          dayjs(getIntegration.tokenExpiration).isBefore(dayjs())))
    ) {
      const data = await this._refreshIntegrationService
        .refreshForAnalytics(getIntegration, cause)
        .catch((e): false => {
          console.log(e);
          return false;
        });
      if (!data) {
        return [];
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this._integrationService.disconnectChannel(orgId, getIntegration);
        return [];
      }
    }

    try {
      return await integrationProvider.missing(
        getIntegration.internalId,
        getIntegration.token
      );
    } catch (e) {
      console.log(e);
      if (e instanceof Disconnect) {
        await this._integrationService.disconnectChannel(
          orgId,
          getIntegration,
          ...(e.message ? [e.message] : [])
        );
        return [];
      }
      if (e instanceof RefreshToken && !forceRefresh) {
        if (integrationProvider.supportsTokenRefresh === false) {
          await this._integrationService.disconnectChannel(
            orgId,
            getIntegration,
            ...(e.message ? [e.message] : [])
          );
          return [];
        }
        return this.getMissingContent(
          orgId,
          postId,
          true,
          allowedIntegrationIds,
          getIntegration.token,
          e.message
        );
      }
    }

    return [];
  }

  async getPostById(
    postId: string,
    orgId: string,
    allowedIntegrationIds?: string[]
  ) {
    return this._postRepository.getPostById(
      postId,
      orgId,
      allowedIntegrationIds
    );
  }

  async getPostTimeline(
    postId: string,
    orgId: string,
    allowedIntegrationIds?: string[]
  ) {
    return this._postRepository.getPostTimeline(
      postId,
      orgId,
      allowedIntegrationIds
    );
  }

  // Whether the post is on a channel of one of these providers
  async isPostOfProviders(
    orgId: string,
    postId: string,
    providers: string[],
    allowedIntegrationIds?: string[]
  ) {
    const post = await this._postRepository.getPostTimeline(
      postId,
      orgId,
      allowedIntegrationIds
    );
    return (
      !!post?.integration &&
      providers.includes(post.integration.providerIdentifier)
    );
  }

  async updateReleaseId(orgId: string, postId: string, releaseId: string) {
    const post = await this._postRepository.getPostById(postId, orgId);

    // the URL is a bonus: connecting must not fail when it cannot be fetched
    let releaseURL: string | undefined;
    if (post?.releaseId === 'missing') {
      try {
        releaseURL = await this._integrationManager
          .getSocialIntegration(post.integration.providerIdentifier)
          .releaseUrl?.(
            post.integration.token,
            String(releaseId),
            post.integration
          );
      } catch (e) {
        console.log(e);
      }
    }

    return this._postRepository.updateReleaseId(
      postId,
      orgId,
      releaseId,
      releaseURL
    );
  }

  async resolveRelease(
    orgId: string,
    post: {
      id: string;
      releaseId: string;
      releaseURL: string;
      settings: string;
      publishDate: Date;
      publishedAt?: Date | null;
      integration: Integration;
    }
  ) {
    const integrationProvider = this._integrationManager.getSocialIntegration(
      post.integration.providerIdentifier
    );

    const resolved = await integrationProvider.resolveReleaseId?.(
      post.integration.token,
      post.releaseId,
      post.integration,
      JSON.parse(post.settings || '{}'),
      post.releaseURL,
      post.publishedAt || post.publishDate
    );
    if (
      !resolved ||
      !('postId' in resolved) ||
      resolved.postId === post.releaseId
    ) {
      return {
        releaseId: post.releaseId,
        releaseURL: post.releaseURL,
        pending: !!resolved && 'pending' in resolved,
        unavailable: !!resolved && 'unavailable' in resolved,
      };
    }

    // Recurrences can reuse the same post ID and even the same "missing"
    // placeholder. Only the URL fragment identifies some pending uploads.
    const updated = await this._postRepository.updatePublishedReleaseIfMatching(
      post.id,
      post.releaseId,
      resolved.postId,
      resolved.releaseURL,
      {
        organizationId: orgId,
        integrationId: post.integration.id,
        releaseURL: post.releaseURL ?? null,
        publishedAt: post.publishedAt ?? null,
      }
    );
    if (!updated) {
      // The calendar falls back to its cached link unless asked to retry.
      return {
        releaseId: '',
        releaseURL: '',
        pending: true,
        unavailable: false,
      };
    }
    return {
      releaseId: resolved.postId,
      releaseURL: resolved.releaseURL,
      pending: false,
      unavailable: false,
    };
  }

  async getReleaseURL(
    orgId: string,
    postId: string,
    forceRefresh = false,
    cause = ''
  ): Promise<{
    releaseURL: string;
    pending?: boolean;
    unavailable?: boolean;
    reconnect?: boolean;
  }> {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || !post.releaseURL) {
      return { releaseURL: '' };
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      post.integration.providerIdentifier
    );

    if (!integrationProvider.resolveReleaseId) {
      return { releaseURL: post.releaseURL };
    }

    const getIntegration = post.integration!;

    // only refreshed once the platform rejects the token, so a post that is
    // already resolved never reaches the platform
    if (forceRefresh) {
      const data = await this._refreshIntegrationService.refresh(
        getIntegration,
        cause
      );
      if (!data) {
        return { releaseURL: post.releaseURL, reconnect: true };
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this._integrationService.disconnectChannel(orgId, getIntegration);
        return { releaseURL: post.releaseURL, reconnect: true };
      }
    }

    try {
      const { releaseURL, pending, unavailable } = await this.resolveRelease(
        orgId,
        post
      );
      return { releaseURL, pending, unavailable };
    } catch (e) {
      console.log(e);
      if (e instanceof Disconnect) {
        await this._integrationService.disconnectChannel(
          orgId,
          getIntegration,
          ...(e.message ? [e.message] : [])
        );
        return { releaseURL: post.releaseURL, reconnect: true };
      }
      if (e instanceof RefreshToken && !forceRefresh) {
        return this.getReleaseURL(orgId, postId, true, e.message);
      }
    }

    return { releaseURL: post.releaseURL, pending: true };
  }

  async checkPostAnalytics(
    orgId: string,
    postId: string,
    date: number,
    forceRefresh = false,
    allowedIntegrationIds?: string[]
  ): Promise<AnalyticsData[] | { missing: true }> {
    const { analytics, missing } = await this.loadPostAnalytics(
      orgId,
      postId,
      date,
      forceRefresh,
      allowedIntegrationIds
    );
    return missing ? { missing } : analytics;
  }

  async getPostAnalyticsReport(
    orgId: string,
    postId: string,
    date: number,
    allowedIntegrationIds?: string[]
  ): Promise<PostAnalyticsReport> {
    const { analytics, status, missingScopes } = await this.loadPostAnalytics(
      orgId,
      postId,
      date,
      false,
      allowedIntegrationIds
    );
    return { analytics, status, missingScopes };
  }

  private async loadPostAnalytics(
    orgId: string,
    postId: string,
    date: number,
    forceRefresh: boolean,
    allowedIntegrationIds?: string[],
    failedToken?: string
  ): Promise<PostAnalyticsReport & { missing?: true }> {
    const empty = (
      status: PostAnalyticsStatus,
      missingScopes: string[] = []
    ) => ({ analytics: [] as AnalyticsData[], status, missingScopes });

    const post = await this._postRepository.getPostById(
      postId,
      orgId,
      allowedIntegrationIds
    );
    // A post outside the token's channels must look the same as a missing one.
    if (
      !post ||
      !isIntegrationAllowed(allowedIntegrationIds, post.integrationId)
    ) {
      return empty('unavailable');
    }

    if (!post.releaseId) {
      return empty('not_published');
    }

    // Handed to the platform, but we never learned the platform's post ID.
    if (post.releaseId === 'missing') {
      return { ...empty('unavailable'), missing: true };
    }

    const getIntegration = post.integration;
    if (
      !getIntegration ||
      getIntegration.deletedAt ||
      getIntegration.inBetweenSteps ||
      getIntegration.refreshNeeded
    ) {
      return empty('reconnect_required');
    }

    if (getIntegration.disabled) {
      return empty('unavailable');
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    if (!integrationProvider?.postAnalytics) {
      return empty('unavailable');
    }

    const canProactivelyRefresh =
      integrationProvider.supportsTokenRefresh !== false &&
      !integrationProvider.noRefreshBeforeCall;
    const tokenAlreadyRotated =
      failedToken !== undefined && getIntegration.token !== failedToken;

    if (
      !tokenAlreadyRotated &&
      (forceRefresh ||
        (canProactivelyRefresh &&
          Boolean(getIntegration.tokenExpiration) &&
          dayjs(getIntegration.tokenExpiration).isBefore(dayjs())))
    ) {
      let data: false | AuthTokenDetails;
      try {
        data = await this._refreshIntegrationService.refreshForAnalytics(
          getIntegration
        );
      } catch (e) {
        console.log(e);
        return empty('unavailable');
      }
      if (!data) {
        return empty('reconnect_required');
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this._integrationService.disconnectChannel(orgId, getIntegration);
        return empty('reconnect_required');
      }
    }

    // A recurring or rescheduled post publishes again under the same id
    const cacheKey = `integration:${orgId}:${post.id}:${post.releaseId}:${date}`;
    const getIntegrationData = await ioRedis.get(cacheKey);
    if (getIntegrationData) {
      const cached = JSON.parse(getIntegrationData) as AnalyticsData[];
      return cached?.length
        ? { analytics: cached, status: 'ok', missingScopes: [] }
        : empty('unavailable');
    }

    try {
      const { releaseId } = await this.resolveRelease(orgId, post);
      if (!releaseId) {
        return empty('unavailable');
      }

      const loadAnalytics = this._integrationService.withPeriodTotals(
        await integrationProvider.postAnalytics(
          getIntegration.internalId,
          getIntegration.token,
          releaseId,
          date,
          getIntegration
        )
      );
      await ioRedis.set(
        cacheKey,
        JSON.stringify(loadAnalytics),
        'EX',
        !process.env.NODE_ENV || process.env.NODE_ENV === 'development'
          ? 1
          : // an empty result can be a failed request, don't keep it for long
            (loadAnalytics.length &&
              integrationProvider.analyticsCache?.(
                post.publishedAt || post.publishDate
              )) ||
              3600
      );
      return loadAnalytics?.length
        ? { analytics: loadAnalytics, status: 'ok', missingScopes: [] }
        : empty('unavailable');
    } catch (e) {
      if (e instanceof Disconnect) {
        await this._integrationService.disconnectChannel(
          orgId,
          getIntegration,
          ...(e.message ? [e.message] : [])
        );
        return empty('reconnect_required');
      }
      if (e instanceof PostAnalyticsError) {
        return empty(e.status, e.missingScopes);
      }
      console.log(e);
      if (e instanceof RefreshToken && !isTemporaryAnswer(e)) {
        if (forceRefresh) {
          return empty('reconnect_required');
        }
        if (integrationProvider.supportsTokenRefresh === false) {
          await this._integrationService.disconnectChannel(
            orgId,
            getIntegration,
            ...(e.message ? [e.message] : [])
          );
          return empty('reconnect_required');
        }
        return this.loadPostAnalytics(
          orgId,
          postId,
          date,
          true,
          allowedIntegrationIds,
          getIntegration.token
        );
      }
    }

    return empty('unavailable');
  }

  // The channel's latest published posts of the period with each one's
  // metrics, for the analytics page. Loaded one after another, so a token
  // refresh made by the first post is reused by the next ones instead of
  // racing it; each post's metrics are cached like the statistics modal's.
  async getChannelPostsAnalytics(
    orgId: string,
    integrationId: string,
    date: number
  ) {
    const days = date > 0 ? date : 7;

    // Nothing to load for a channel that can't be called or has no post metrics
    const integration = await this._integrationService.getIntegrationById(
      orgId,
      integrationId
    );
    if (
      !integration ||
      integration.deletedAt ||
      integration.disabled ||
      integration.refreshNeeded ||
      !this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      )?.postAnalytics
    ) {
      return [];
    }

    const posts = await this._postRepository.getPublishedPostsByIntegration(
      orgId,
      integrationId,
      dayjs().subtract(days, 'day').toDate(),
      10
    );

    const list = [];
    for (const post of posts) {
      const analytics = await this.checkPostAnalytics(orgId, post.id, days);

      let media: { path?: string; thumbnail?: string } | undefined;
      try {
        media = JSON.parse(post.image || '[]')?.[0];
      } catch (err) {
        media = undefined;
      }

      list.push({
        id: post.id,
        // by characters, so an emoji or a styled letter is never cut in half
        content: Array.from(
          stripHtmlValidation('normal', post.content || '', true)
        )
          .slice(0, 200)
          .join(''),
        image: media?.thumbnail || media?.path || '',
        publishDate: post.publishDate,
        releaseURL: post.releaseURL,
        analytics: Array.isArray(analytics)
          ? analytics.map((metric) => ({
              label: metric.label,
              total: metric.total ?? String(metric.data?.[0]?.total ?? ''),
              ...(metric.average ? { average: true } : {}),
              ...(metric.ratio ? { ratio: true } : {}),
            }))
          : [],
      });
    }

    return list;
  }

  async getStatistics(
    orgId: string,
    id: string,
    allowedIntegrationIds?: string[]
  ) {
    const getPost = await this.getPostsRecursively(
      id,
      true,
      orgId,
      true,
      allowedIntegrationIds
    );
    if (
      !getPost.length ||
      !isIntegrationAllowed(allowedIntegrationIds, getPost[0].integration?.id)
    ) {
      return {
        clicks: [],
      };
    }
    const content = getPost.map((p) => p.content);
    const shortLinksTracking = await this._shortLinkService.getStatistics(
      content
    );

    return {
      clicks: shortLinksTracking,
    };
  }

  async mapTypeToPost(
    body: CreatePostDto,
    organization: string,
    replaceDraft: boolean = false,
    allowedIntegrationIds?: string[]
  ): Promise<CreatePostDto> {
    if (!body?.posts?.every((p) => p?.integration?.id)) {
      throw new BadRequestException('All posts must have an integration id');
    }

    const mappedValues = {
      ...body,
      type: replaceDraft ? 'schedule' : body?.type,
      posts: await Promise.all(
        body?.posts?.map(async (post) => {
          const integration = await this._integrationService.getIntegrationById(
            organization,
            post.integration.id,
            allowedIntegrationIds
          );

          if (!integration || integration.deletedAt) {
            throw new BadRequestException(
              `Integration with id ${post.integration.id} not found`
            );
          }

          return {
            type: replaceDraft ? 'schedule' : body?.type,
            ...post,
            settings: {
              ...(post.settings || ({} as any)),
              __type: integration.providerIdentifier,
            },
          };
        }) || []
      ),
    };

    const validationPipe = new ValidationPipe({
      skipMissingProperties: false,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    });

    return await validationPipe.transform(mappedValues, {
      type: 'body',
      metatype: CreatePostDto,
    });
  }

  async getPostsRecursively(
    id: string,
    includeIntegration = false,
    orgId?: string,
    isFirst?: boolean,
    allowedIntegrationIds?: string[]
  ): Promise<PostWithConditionals[]> {
    const post = await this._postRepository.getPost(
      id,
      includeIntegration,
      orgId,
      isFirst,
      allowedIntegrationIds
    );

    if (!post) {
      return [];
    }

    return [
      post!,
      ...(post?.childrenPost?.length
        ? await this.getPostsRecursively(
            post?.childrenPost?.[0]?.id,
            false,
            orgId,
            false,
            allowedIntegrationIds
          )
        : []),
    ];
  }

  // the card of the public preview: read only for the link saved in the post,
  // never a url its viewer chose, and cached as every view would fetch it
  async getPreviewLinkCard(post: {
    settings: string | null;
    image: string | null;
    integration?: { providerIdentifier: string } | null;
  }) {
    const provider = this._integrationManager.getSocialIntegration(
      post.integration?.providerIdentifier || ''
    );
    const settings = JSON.parse(post.settings || '{}');
    const url = provider?.linkPreviewUrl
      ? provider.linkPreviewUrl(settings)
      : provider?.autoLinkPreview
      ? settings?.url
      : undefined;
    if (!url || JSON.parse(post.image || '[]').length) {
      return null;
    }

    const cached = await ioRedis.get(`link-preview:${url}`);
    if (cached) {
      return JSON.parse(cached) as LinkPreview | null;
    }

    const preview = await fetchLinkPreview(url);
    await ioRedis.set(
      `link-preview:${url}`,
      JSON.stringify(preview),
      'EX',
      3600
    );
    return preview;
  }

  async getPosts(
    orgId: string,
    query: GetPostsDto,
    allowedIntegrationIds?: string[],
    includeAttachments = false,
    providers?: string[]
  ) {
    return this._postRepository.getPosts(
      orgId,
      query,
      allowedIntegrationIds,
      includeAttachments,
      providers
    );
  }

  async getPostsPage(
    orgId: string,
    query: GetPostsDto,
    pageSize: number,
    providers?: string[],
    allowedIntegrationIds?: string[]
  ) {
    const rows = await this._postRepository.getPosts(
      orgId,
      query,
      allowedIntegrationIds,
      !!query.includeAttachments,
      providers
    );
    const all = !query.includeAttachments
      ? rows
      : rows.map(({ image, ...post }: any) => {
          let attachments = [];
          try {
            attachments = JSON.parse(image || '[]');
          } catch (err) {}
          return {
            ...post,
            attachments: (Array.isArray(attachments) ? attachments : [])
              .filter((a: any) => a?.path)
              .map((a: any) => ({
                ...(a.id ? { id: a.id } : {}),
                path: a.path,
                ...(a.alt ? { alt: a.alt } : {}),
                ...(a.thumbnail ? { thumbnail: a.thumbnail } : {}),
                ...(a.thumbnailTimestamp !== undefined &&
                a.thumbnailTimestamp !== null
                  ? { thumbnailTimestamp: a.thumbnailTimestamp }
                  : {}),
              })),
          };
        });
    if (query.page === undefined) {
      return { posts: all, total: all.length, hasMore: false };
    }

    const sorted = all.sort(
      (a: any, b: any) =>
        dayjs(a.publishDate).valueOf() - dayjs(b.publishDate).valueOf() ||
        a.id.localeCompare(b.id)
    );

    return {
      posts: sorted.slice(query.page * pageSize, (query.page + 1) * pageSize),
      total: all.length,
      page: query.page,
      limit: pageSize,
      hasMore: (query.page + 1) * pageSize < all.length,
    };
  }

  async getPostsMinified(orgId: string, query: GetPostsDto) {
    return minifyPosts({
      posts: await this._postRepository.getPosts(orgId, query),
    });
  }

  async getPostsList(
    orgId: string,
    query: GetPostsListDto,
    allowedIntegrationIds?: string[]
  ) {
    return minifyPostsList(
      await this._postRepository.getPostsList(
        orgId,
        query,
        allowedIntegrationIds
      )
    );
  }

  searchPosts(orgId: string, query: SearchPostsDto) {
    return this._postRepository.searchPosts(orgId, query);
  }

  async updateMedia(id: string, imagesList: any[], convertToJPEG = false) {
    try {
      let imageUpdateNeeded = false;
      const convertedPaths: string[] = [];
      const getImageList = await Promise.all(
        (
          await Promise.all(
            (imagesList || []).map(async (p: any) => {
              if (!p.id) {
                return p;
              }

              if (!p.path) {
                imageUpdateNeeded = true;
                return this._mediaService.getMediaById(p.id);
              }

              // the normalizer may have replaced the file after the post was
              // composed; a record still processing publishes the original
              const fresh = await this._mediaService.getMediaById(p.id);
              if (fresh?.status === 'ready' && fresh.path !== p.path) {
                imageUpdateNeeded = true;
                return { ...p, name: fresh.name, path: fresh.path };
              }

              return p;
            })
          )
        )
          .filter((m) => this.isAllowedMediaPath(m?.path))
          .map((m) => {
            return {
              ...m,
              url:
                m.path.indexOf('http') === -1
                  ? process.env.FRONTEND_URL +
                    '/' +
                    process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY +
                    m.path
                  : m.path,
              type: 'image',
              path:
                m.path.indexOf('http') === -1
                  ? process.env.UPLOAD_DIRECTORY + m.path
                  : m.path,
            };
          })
          .map(async (m) => {
            if (!convertToJPEG) {
              return m;
            }

            if (hasExtension(m.path, 'png')) {
              imageUpdateNeeded = true;
              // the media url is user-influenced, so it goes through the same
              // SSRF-safe client as the providers' media reads
              const response = await getSsrfSafeAxios().get(m.url, {
                responseType: 'arraybuffer',
              });

              const imageBuffer = Buffer.from(response.data);

              // Use sharp to get the metadata of the image
              const buffer = await sharp(imageBuffer)
                .jpeg({ quality: 100 })
                .toBuffer();

              const { path, originalname } = await this.storage.uploadFile({
                buffer,
                mimetype: 'image/jpeg',
                size: buffer.length,
                path: '',
                fieldname: '',
                destination: '',
                stream: new Readable(),
                filename: '',
                originalname: '',
                encoding: '',
              });
              convertedPaths.push(path);

              return {
                ...m,
                name: originalname,
                url:
                  path.indexOf('http') === -1
                    ? process.env.FRONTEND_URL +
                      '/' +
                      process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY +
                      path
                    : path,
                type: 'image',
                path:
                  path.indexOf('http') === -1
                    ? process.env.UPLOAD_DIRECTORY + path
                    : path,
              };
            }

            return m;
          })
      );

      if (imageUpdateNeeded) {
        const { organizationId: org } = await this._postRepository.updateImages(
          id,
          JSON.stringify(getImageList)
        );
        for (const path of convertedPaths) {
          await this._mediaService.saveHiddenFile(org, path);
        }
      }

      return getImageList;
    } catch (err: any) {
      return (imagesList || []).filter((m) => this.isAllowedMediaPath(m?.path));
    }
  }

  // a media path that isn't a remote url is read straight from the worker's
  // disk, so it has to resolve inside UPLOAD_DIRECTORY
  private isAllowedMediaPath(path: unknown) {
    if (typeof path !== 'string' || /^https?:\/\//.test(path)) {
      return true;
    }

    // containing "http" anywhere skips the UPLOAD_DIRECTORY prefix, and the
    // providers would then read it relative to the working directory
    if (path.indexOf('http') > -1) {
      return false;
    }

    const base = resolve(String(process.env.UPLOAD_DIRECTORY));
    const filePath = resolve(process.env.UPLOAD_DIRECTORY + path);
    return filePath.startsWith(base + sep);
  }

  async getPostGroupDebugExport(orgId: string, group: string) {
    const loadAll = await this._postRepository.getPostsByGroup(orgId, group);
    const errors = await this._postRepository.getErrorsByPostIds(
      loadAll.map((p) => p.id)
    );
    const posts = this.arrangePostsByGroup(loadAll, undefined);
    const rootPost = posts[0] as any;

    return {
      type: 'draft' as const,
      shortLink: false,
      date: rootPost.publishDate.toISOString(),
      tags:
        rootPost.tags?.map((t: any) => ({
          value: t.tag.id,
          label: t.tag.name,
        })) || [],
      posts: [
        {
          integration: { id: 'REPLACE_WITH_LOCAL_INTEGRATION_ID' },
          group: rootPost.group,
          settings: JSON.parse(rootPost.settings || '{}'),
          value: posts.map((post) => ({
            content: post.content,
            image: JSON.parse(post.image || '[]'),
            delay: post.delay || 0,
          })),
        },
      ],
      _debug: {
        providerIdentifier: rootPost.integration?.providerIdentifier,
        providerName: rootPost.integration?.name,
        state: rootPost.state,
        error: rootPost.error,
        errors: errors.map((e) => ({
          message: e.message,
          platform: e.platform,
          body: e.body,
          createdAt: e.createdAt,
        })),
        originalGroup: group,
        originalPublishDate: rootPost.publishDate,
        exportedAt: new Date().toISOString(),
      },
    };
  }

  async getPostsByGroup(orgId: string, group: string) {
    const loadAll = await this._postRepository.getPostsByGroup(orgId, group);
    const posts = this.arrangePostsByGroup(loadAll, undefined);
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }

    const batch = posts[0].batchId
      ? await this._postRepository.getPostsByBatch(
          orgId,
          posts[0].batchId,
          group
        )
      : [];

    // the other channels the post was created with, the editor holds one
    // post per channel, and a channel that repeats differently is its own post
    const siblings = uniqBy(
      Object.values(groupBy(batch, (post) => post.group))
        .map((batchPosts) => this.arrangePostsByGroup(batchPosts, undefined))
        .filter(
          (batchPosts) =>
            batchPosts.length &&
            batchPosts[0].integrationId !== posts[0].integrationId &&
            batchPosts[0].intervalInDays === posts[0].intervalInDays
        ),
      (batchPosts) => batchPosts[0].integrationId
    );

    return {
      ...(await this.groupForEditor(posts)),
      siblings: await Promise.all(
        siblings.map((batchPosts) => this.groupForEditor(batchPosts))
      ),
    };
  }

  // the post as the editor loads it, its channel without the tokens
  private async groupForEditor(
    posts: PostWithConditionals[],
    convertToJPEG = false
  ) {
    return {
      group: posts?.[0]?.group,
      posts: await Promise.all(
        (posts || []).map(async ({ integration, ...post }) => ({
          ...post,
          ...(integration
            ? {
                integration: {
                  id: integration.id,
                  name: integration.name,
                  picture: integration.picture,
                  providerIdentifier: integration.providerIdentifier,
                  profile: integration.profile,
                },
              }
            : {}),
          image: await this.updateMedia(
            post.id,
            JSON.parse(post.image || '[]'),
            convertToJPEG
          ),
        }))
      ),
      integrationPicture: posts[0]?.integration?.picture,
      integration: posts[0].integrationId,
      // the editor keeps the automation with the channel's settings, it is
      // taken out of them again when the post is saved
      settings: {
        ...JSON.parse(posts[0].settings || '{}'),
        ...(posts[0].automationId
          ? { automationId: posts[0].automationId }
          : {}),
      },
    };
  }

  arrangePostsByGroup(all: any, parent?: string): PostWithConditionals[] {
    const findAll = all
      .filter((p: any) =>
        !parent ? !p.parentPostId : p.parentPostId === parent
      )
      .map(({ integration, ...all }: any) => ({
        ...all,
        ...(!parent ? { integration } : {}),
      }));

    return [
      ...findAll,
      ...(findAll.length
        ? findAll.flatMap((p: any) => this.arrangePostsByGroup(all, p.id))
        : []),
    ];
  }

  async getPost(
    orgId: string,
    id: string,
    convertToJPEG = false,
    allowedIntegrationIds?: string[]
  ) {
    const posts = await this.getPostsRecursively(
      id,
      true,
      orgId,
      true,
      allowedIntegrationIds
    );
    if (
      !posts?.[0] ||
      posts.some(
        (p) => !isIntegrationAllowed(allowedIntegrationIds, p.integrationId)
      )
    ) {
      throw new NotFoundException('Post not found');
    }

    return this.groupForEditor(posts, convertToJPEG);
  }

  async getOldPosts(orgId: string, date: string) {
    return this._postRepository.getOldPosts(orgId, date);
  }

  async getInternalPostsByIds(
    orgId: string,
    ids: string[],
    allowedIntegrationIds?: string[]
  ): Promise<any[]> {
    if (!ids.length) {
      return [];
    }
    return this._postRepository.getInternalPostsByIds(
      orgId,
      ids,
      allowedIntegrationIds
    );
  }

  async getInternalPostsByIntegrationWindow(
    orgId: string,
    integrationIds: string[],
    options: {
      startDate?: string;
      endDate?: string;
      states?: State[];
      limit?: number;
    },
    allowedIntegrationIds?: string[]
  ): Promise<any[]> {
    if (!integrationIds.length) {
      return [];
    }

    return this._postRepository.getInternalPostsByIntegrationWindow(
      orgId,
      integrationIds,
      options.startDate ? dayjs.utc(options.startDate).toDate() : undefined,
      options.endDate ? dayjs.utc(options.endDate).toDate() : undefined,
      options.states,
      allowedIntegrationIds,
      options.limit
    );
  }

  public async updateTags(orgId: string, post: Post[]): Promise<Post[]> {
    const plainText = JSON.stringify(post);
    const extract = Array.from(
      plainText.match(/\(post:[a-zA-Z0-9-_]+\)/g) || []
    );
    if (!extract.length) {
      return post;
    }

    const ids = (extract || []).map((e) =>
      e.replace('(post:', '').replace(')', '')
    );
    const urls = await this._postRepository.getPostUrls(orgId, ids);
    const replaceTags = (text: string, escape = (url: string) => url) =>
      ids.reduce((acc, value) => {
        const findUrl = urls?.find?.((u) => u.id === value)?.releaseURL || '';
        return acc.replace(new RegExp(`\\(post:${value}\\)`, 'g'), () =>
          escape(findUrl.split(',')[0])
        );
      }, text);

    // the release url is whatever the platform answered, so it only goes where
    // a tag is written, the content and the settings (escaped for their json),
    // and never into the media list, which was validated before this runs
    return post.map((p) => ({
      ...p,
      content: p.content && replaceTags(p.content),
      settings:
        p.settings &&
        replaceTags(p.settings, (url) => JSON.stringify(url).slice(1, -1)),
    }));
  }

  public async checkInternalPlug(
    integration: Integration,
    orgId: string,
    id: string,
    settings: any
  ) {
    const plugs = Object.entries(settings).filter(([key]) => {
      return key.indexOf('plug-') > -1;
    });

    if (plugs.length === 0) {
      return [];
    }

    const parsePlugs = plugs.reduce((all, [key, value]) => {
      const [_, name, identifier] = key.split('--');
      all[name] = all[name] || { name };
      all[name][identifier] = value;
      return all;
    }, {} as any);

    const list: {
      name: string;
      integrations: { id: string }[];
      delay: string;
      active: boolean;
    }[] = Object.values(parsePlugs);

    return (list || []).flatMap((trigger) => {
      return (trigger?.integrations || []).flatMap((int) => ({
        type: 'internal-plug',
        post: id,
        originalIntegration: integration.id,
        integration: int.id,
        plugName: trigger.name,
        orgId: orgId,
        delay: +trigger.delay,
        information: trigger,
      }));
    });
  }

  public async checkPlugs(
    orgId: string,
    providerName: string,
    integrationId: string
  ) {
    const loadAllPlugs = this._integrationManager.getAllPlugs();
    const getPlugs = await this._integrationService.getPlugs(
      orgId,
      integrationId
    );

    const currentPlug = loadAllPlugs.find((p) => p.identifier === providerName);

    return getPlugs
      .filter((plug) => {
        return currentPlug?.plugs?.some(
          (p: any) => p.methodName === plug.plugFunction
        );
      })
      .map((plug) => {
        const runPlug = currentPlug?.plugs?.find(
          (p: any) => p.methodName === plug.plugFunction
        )!;
        return {
          type: 'global',
          plugId: plug.id,
          delay: runPlug.runEveryMilliseconds,
          totalRuns: runPlug.totalRuns,
        };
      });
  }

  async deletePost(
    orgId: string,
    group: string,
    allowedIntegrationIds?: string[]
  ) {
    if (
      allowedIntegrationIds?.length &&
      (await this._postRepository.countPostsOutsideScope(
        orgId,
        [],
        group,
        allowedIntegrationIds
      ))
    ) {
      throw new BadRequestException('Post not found');
    }

    const post = await this._postRepository.deletePost(
      orgId,
      group,
      allowedIntegrationIds
    );

    if (post?.id) {
      try {
        const workflows = this._temporalService.client
          .getRawClient()
          ?.workflow.list({
            query: `postId="${post.id}" AND ExecutionStatus="Running"`,
          });

        for await (const executionInfo of workflows) {
          try {
            const workflow =
              await this._temporalService.client.getWorkflowHandle(
                executionInfo.workflowId
              );
            if (
              workflow &&
              (await workflow.describe()).status.name !== 'TERMINATED'
            ) {
              await workflow.terminate();
            }
          } catch (err) {}
        }
      } catch (err) {}

      return { id: post.id };
    }

    return { error: true };
  }

  async countPostsFromDay(orgId: string, date: Date) {
    return this._postRepository.countPostsFromDay(orgId, date);
  }

  getPostByForWebhookId(
    id: string,
    integrationId: string,
    orgId: string,
    kind: 'internal' | 'release'
  ) {
    return this._postRepository.getPostByForWebhookId(
      id,
      integrationId,
      orgId,
      kind
    );
  }

  waitForScheduleChange(orgId: string, id: string) {
    return this._postRepository.waitForScheduleChange(orgId, id);
  }

  async startWorkflow(
    taskQueue: string,
    postId: string,
    orgId: string,
    state: State
  ) {
    const workflow = await this.prepareWorkflow(
      taskQueue,
      postId,
      orgId,
      state
    );
    await workflow?.start?.();
    await workflow?.stopPrevious();
  }

  private async prepareWorkflow(
    taskQueue: string,
    postId: string,
    orgId: string,
    state: State,
    replaceBefore?: Date
  ) {
    const rawClient = this._temporalService.client?.getRawClient();
    if (!rawClient) {
      if (state === 'DRAFT') {
        return;
      }
      const message = `Temporal client is unavailable; could not start workflow for post ${postId}`;
      this.logger.error(message);
      throw new ServiceUnavailableException(message);
    }

    const mainId = `post_${postId}`;
    const oldRuns: { workflowId: string; runId: string }[] = [];
    try {
      const workflows = rawClient.workflow.list({
        query: `postId="${postId}" AND ExecutionStatus="Running"`,
      });

      for await (const { workflowId, runId } of workflows) {
        // Temporal replaces the main workflow atomically. Snapshot the
        // remaining runs before a replacement can spawn its own children.
        if (runId && (state === 'DRAFT' || workflowId !== mainId)) {
          oldRuns.push({ workflowId, runId });
        }
      }
    } catch (err) {
      this.logger.warn(
        `Failed to list running workflows for post ${postId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    const start = async (deadline?: number) => {
      // Waiting for the database or the workflow list can take us past the
      // original timer. Never abandon an upload that may now be in progress.
      if (replaceBefore && Date.now() >= replaceBefore.getTime()) {
        throw new ConflictException(
          'This post is already due. Check the channel before rescheduling.'
        );
      }
      try {
        const launch = () =>
          rawClient.workflow.start('postWorkflowV113', {
            workflowId: mainId,
            taskQueue: 'main',
            workflowIdConflictPolicy: 'TERMINATE_EXISTING',
            args: [
              {
                taskQueue: taskQueue,
                postId: postId,
                organizationId: orgId,
              },
            ],
            typedSearchAttributes: new TypedSearchAttributes([
              {
                key: postIdSearchParam,
                value: postId,
              },
              {
                key: organizationId,
                value: orgId,
              },
            ]),
          });
        if (deadline === undefined) {
          await launch();
        } else {
          await rawClient.withDeadline(deadline, launch);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Failed to start postWorkflowV113 for post ${postId} (org ${orgId}, queue ${taskQueue}): ${detail}`,
          err instanceof Error ? err.stack : undefined
        );
        throw new ServiceUnavailableException(
          `Failed to schedule post workflow: ${detail}`
        );
      }
    };

    // Only clean up pinned runs after the replacement and its date commit.
    const stopPrevious = async () => {
      for (const { workflowId, runId } of oldRuns) {
        try {
          const workflow = await this._temporalService.client.getWorkflowHandle(
            workflowId,
            runId
          );
          if ((await workflow.describe()).status.name === 'RUNNING') {
            await workflow.terminate();
          }
        } catch (err) {
          this.logger.warn(
            `Failed to terminate existing workflow ${workflowId} for post ${postId}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    };
    return { start: state === 'DRAFT' ? undefined : start, stopPrevious };
  }

  /**
   * Server-side validation that used to live on the client (`checkValidity` +
   * the manage modal loop). Runs the provider's settings DTO validation, the
   * provider `checkValidity` (media rules) and the empty-content / too-long
   * character checks. Returns one result per post so the frontend can show the
   * same toasts it did before — and so `/posts` can refuse to create invalid
   * posts.
   */
  async validatePosts(
    orgId: string,
    posts: Array<{
      integration: { id: string };
      value: Array<{
        content?: string;
        image?: Array<{ path: string; thumbnail?: string }>;
      }>;
      settings?: any;
    }>
  ) {
    return Promise.all(
      (posts || []).map(async (post) => {
        const integration = await this._integrationService.getIntegrationById(
          orgId,
          post?.integration?.id
        );

        if (!integration || integration.deletedAt) {
          throw new BadRequestException(
            `Integration with id ${post?.integration?.id} not found`
          );
        }

        const provider = this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        );

        let additionalSettings: any[] = [];
        try {
          additionalSettings = JSON.parse(
            integration.additionalSettings || '[]'
          );
        } catch {
          additionalSettings = [];
        }

        const settings = post.settings || {};
        const media = (post.value || []).map((p) => p.image || []);

        // Settings DTO validation — mirrors the client `form.trigger()`.
        let valid = true;
        let settingsError = '';
        if (provider?.dto) {
          const instance = plainToInstance(provider.dto, settings, {
            enableImplicitConversion: false,
          });
          const validationErrors = await validate(instance as object, {
            skipMissingProperties: false,
          });
          settingsError = this.firstValidationError(validationErrors);
          valid = validationErrors.length === 0;
        }

        // Only the stored channel can tell us which permissions were granted.
        let errors: string | true = true;
        try {
          const restriction =
            media.length > 1 && provider.commentRestriction?.(integration);
          errors =
            restriction ||
            (await provider.checkValidity(media, settings, additionalSettings));
        } catch (err: any) {
          errors = err?.message || 'Invalid media';
        }

        const maximumCharacters = provider.maxLength(
          additionalSettings,
          settings
        );

        const emptyContent = (post.value || []).some((a) => {
          const strip = stripHtmlValidation('normal', a.content || '', true);
          const length = countLength(integration.providerIdentifier, strip);
          return length === 0 && (a.image || []).length === 0;
        });

        const tooLong = (post.value || []).some((a) => {
          const strip = stripHtmlValidation('normal', a.content || '', true);
          const counted = countLength(integration.providerIdentifier, strip);
          return counted > (maximumCharacters || 1000000);
        });

        return {
          id: integration.id,
          identifier: integration.providerIdentifier,
          name: integration.name,
          valid,
          settingsError,
          errors,
          emptyContent,
          tooLong,
          maximumCharacters,
        };
      })
    );
  }

  /** Returns the first class-validator message (incl. nested children), or ''. */
  private firstValidationError(errors: any[]): string {
    for (const e of errors || []) {
      if (e?.constraints) {
        return Object.values(e.constraints as Record<string, string>)[0] || '';
      }
      const child = e?.children?.length
        ? this.firstValidationError(e.children)
        : '';
      if (child) {
        return child;
      }
    }
    return '';
  }

  async createPost(
    orgId: string,
    body: CreatePostDto,
    creationMethodOrAllowedIntegrationIds: CreationMethod | string[] = 'WEB',
    allowedIntegrationIds?: string[],
    keepGroup = false
  ): Promise<any[]> {
    const creationMethod = Array.isArray(creationMethodOrAllowedIntegrationIds)
      ? 'API'
      : creationMethodOrAllowedIntegrationIds;
    const scopedIntegrationIds = Array.isArray(
      creationMethodOrAllowedIntegrationIds
    )
      ? creationMethodOrAllowedIntegrationIds
      : allowedIntegrationIds;
    const postList = [];
    const batchId = uuidv4();

    // an automation of another organization or platform is never attached,
    // and one that was deleted since the editor loaded the post is removed
    for (const post of body.posts) {
      if (!isIntegrationAllowed(scopedIntegrationIds, post.integration.id)) {
        throw new BadRequestException('Integration not found');
      }

      // Validate every channel, existing post and group before writing any
      // part of a multi-channel request. The editor also generates new IDs.
      const postIds = [
        ...new Set((post.value || []).map((p) => p.id).filter(Boolean)),
      ];
      if (
        await this._postRepository.countPostsOutsideScope(
          orgId,
          postIds,
          post.group,
          scopedIntegrationIds
        )
      ) {
        throw new NotFoundException('Post not found');
      }

      if (
        post.automationId &&
        !(await this._automationService.canAttach(
          orgId,
          post.automationId,
          (post.settings as any)?.__type
        ))
      ) {
        post.automationId = '';
      }
    }

    const autoLinkPreview =
      body.posts.some(
        (post) =>
          this._integrationManager.getSocialIntegration(
            (post.settings as any)?.__type
          )?.autoLinkPreview
      ) &&
      !!(await this._organizationService.getAutoLinkPreview(orgId))
        ?.autoLinkPreview;

    for (const post of body.posts) {
      const provider = this._integrationManager.getSocialIntegration(
        (post.settings as any)?.__type
      );
      const removeLinks = !!provider?.stripLinks?.(post.settings);

      // a post without media gets its first link as the link preview card,
      // unless the settings already hold a url ("" keeps it without a card)
      if (
        autoLinkPreview &&
        provider?.autoLinkPreview &&
        post.settings &&
        (post.settings as any).url === undefined &&
        !post.value?.[0]?.image?.length
      ) {
        const link = firstLink(post.value?.[0]?.content);
        if (link) {
          (post.settings as any).url = link;
        }
      }

      const messages = (post.value || []).map((p) => p.content);
      // No point shortlinking links on platforms that strip them out anyway
      const updateContent =
        !body.shortLink || removeLinks
          ? messages
          : await this._shortLinkService.convertTextToShortLinks(
              orgId,
              messages
            );

      post.value = (post.value || []).map((p, i) => ({
        ...p,
        content: removeLinks ? stripLinks(updateContent[i]) : updateContent[i],
      }));

      const { posts } = await this._postRepository.createOrUpdatePost(
        body.type,
        orgId,
        body.type === 'now'
          ? dayjs().format('YYYY-MM-DDTHH:mm:00')
          : post.date || body.date,
        post,
        body.tags,
        creationMethod,
        body.inter,
        keepGroup,
        batchId,
        scopedIntegrationIds
      );

      if (!posts?.length) {
        return [] as any[];
      }

      // the platform sends the comments only to a subscribed channel, saving a
      // post is also the moment to renew a subscription the platform dropped
      if (post.automationId) {
        this._automationService
          .subscribeIntegration(orgId, post.integration.id)
          .catch(() => {});
      }

      const existingIds = (post.value || []).map((p) => p.id).filter(Boolean);
      await this.detachStaleAnchors(
        posts.filter((p) => existingIds.includes(p.id))
      );

      if (body.type !== 'update') {
        try {
          await this.startWorkflow(
            post.settings.__type.split('-')[0].toLowerCase(),
            posts[0].id,
            orgId,
            posts[0].state
          );
        } catch (err) {
          if (posts[0].state === 'QUEUE') {
            try {
              await this._postRepository.changeState(
                posts[0].id,
                'ERROR',
                err instanceof Error ? err.message : String(err)
              );
            } catch (cleanupErr) {
              this.logger.warn(
                `Failed to mark post ${
                  posts[0].id
                } as ERROR after workflow start failure: ${
                  cleanupErr instanceof Error
                    ? cleanupErr.message
                    : String(cleanupErr)
                }`
              );
            }
          }
          throw err;
        }
      }

      Sentry.metrics.count('post_created', 1);
      postList.push({
        postId: posts[0].id,
        integration: post.integration.id,
      });
    }

    return postList;
  }

  // Update ONLY the provider settings of a not-yet-published post (scheduled or
  // draft). The passed keys are merged into the existing settings; content and
  // publish date stay as they are, so the running publish workflow is left
  // untouched (type "update"). Shared by the agent/MCP tool and the public API
  // PUT /posts/:id/settings so both go through one path.
  async updatePostSettings(
    orgId: string,
    postId: string,
    settings: Record<string, any>,
    creationMethod: CreationMethod,
    allowedIntegrationIds?: string[]
  ) {
    return this.updateUnpublishedPost(
      orgId,
      postId,
      { settings },
      creationMethod,
      allowedIntegrationIds
    );
  }

  // Same as updatePostSettings for the media of the main post: the passed list
  // replaces the existing one, an empty list removes all of it.
  async updatePostAttachments(
    orgId: string,
    postId: string,
    attachments: MediaDto[],
    creationMethod: CreationMethod,
    allowedIntegrationIds?: string[]
  ) {
    return this.updateUnpublishedPost(
      orgId,
      postId,
      { image: attachments },
      creationMethod,
      allowedIntegrationIds
    );
  }

  // Move a not-yet-published post (scheduled or draft) to a new date, like
  // dragging it on the calendar: content, settings and state stay, a scheduled
  // post restarts its workflow for the new date and a draft stays a draft.
  // The date is the local time in the timezone, UTC when none is passed.
  async updatePostDate(
    orgId: string,
    postId: string,
    date: string,
    timezone?: string,
    allowedIntegrationIds?: string[]
  ): Promise<{ postId: string; publishDate: string }> {
    const [root] = await this.getUnpublishedPost(
      orgId,
      postId,
      allowedIntegrationIds
    );

    let newDate = dayjs.utc(date);
    if (!newDate.isValid()) {
      throw new BadRequestException('Invalid date');
    }

    if (timezone) {
      // the local time in the timezone, so it can't carry an offset of its own
      if (
        !/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?$/.test(date)
      ) {
        throw new BadRequestException(
          'Pass the date as YYYY-MM-DDTHH:mm:ss without an offset (Z or +hh:mm) when you pass a timezone, it is the local time in that timezone'
        );
      }

      try {
        newDate = dayjs.tz(date, timezone);
      } catch (err) {
        throw new BadRequestException('Invalid timezone');
      }
    }

    if (!newDate.isAfter(dayjs.utc())) {
      throw new BadRequestException(
        'The new date already passed, pass a date in the future'
      );
    }

    await this.changeDate(
      orgId,
      root.id,
      newDate.toISOString(),
      'update',
      allowedIntegrationIds
    );

    return {
      postId: root.id,
      publishDate: newDate.utc().format('YYYY-MM-DDTHH:mm:ss'),
    };
  }

  // Ordered as post -> comments, root includes integration and tags.
  private async getUnpublishedPost(
    orgId: string,
    postId: string,
    allowedIntegrationIds?: string[]
  ) {
    const ordered = await this.getPostsRecursively(
      postId,
      true,
      orgId,
      true,
      allowedIntegrationIds
    );

    const [root] = ordered;
    if (
      !root ||
      ordered.some(
        (post) =>
          !isIntegrationAllowed(allowedIntegrationIds, post.integrationId)
      )
    ) {
      throw new NotFoundException('Post not found');
    }

    if (root.parentPostId) {
      throw new BadRequestException(
        'This id belongs to a comment, pass the id of the main post'
      );
    }

    if (root.state !== 'QUEUE' && root.state !== 'DRAFT') {
      throw new BadRequestException(
        'Only scheduled posts that were not published yet (or drafts) can be updated'
      );
    }

    if (
      root.state === 'QUEUE' &&
      dayjs.utc(root.publishDate).isBefore(dayjs.utc())
    ) {
      throw new BadRequestException(
        'The publish time of this post already passed, it cannot be updated'
      );
    }

    return ordered;
  }

  private async updateUnpublishedPost(
    orgId: string,
    postId: string,
    changes: { settings?: Record<string, any>; image?: MediaDto[] },
    creationMethod: CreationMethod,
    allowedIntegrationIds?: string[]
  ): Promise<{ postId: string; publishDate: string }> {
    const ordered = await this.getUnpublishedPost(
      orgId,
      postId,
      allowedIntegrationIds
    );
    const [root] = ordered;

    const integration = (root as any).integration;

    let existingSettings: Record<string, any>;
    try {
      existingSettings = JSON.parse(root.settings || '{}');
    } catch (err) {
      existingSettings = {};
    }

    // Merge: only the passed keys change, everything else stays.
    const mergedSettings = {
      ...existingSettings,
      ...(changes.settings || {}),
      __type: integration.providerIdentifier,
    };

    // Keep the existing content/ids so the posts are updated in place (the
    // workflow identity is preserved) - only the passed changes differ.
    const value = ordered.map((p) => {
      let image = [];
      try {
        image = JSON.parse(p.image || '[]');
      } catch (err) {}
      return {
        id: p.id,
        content: p.content,
        delay: p.delay || 0,
        image: p.id === root.id && changes.image ? changes.image : image,
      };
    });

    // Same server-side validation as the dashboard / public create route.
    const [validation] = await this.validatePosts(orgId, [
      {
        integration: { id: integration.id },
        settings: mergedSettings,
        value: value.map((p) => ({ content: p.content, image: p.image })),
      },
    ]);

    if (validation.emptyContent) {
      throw new BadRequestException(
        `${validation.name}: Your post should have at least one character or one image.`
      );
    }

    if (root.state !== 'DRAFT') {
      if (!validation.valid) {
        throw new BadRequestException(
          `${validation.name}: ${
            validation.settingsError || 'Please fix your settings'
          }`
        );
      }

      if (validation.errors !== true) {
        throw new BadRequestException(
          `${validation.name}: ${validation.errors}`
        );
      }

      if (validation.tooLong) {
        throw new BadRequestException(
          `${validation.name}: The maximum characters is ${validation.maximumCharacters}`
        );
      }
    }

    const date = dayjs.utc(root.publishDate).format('YYYY-MM-DDTHH:mm:ss');

    const [output] = await this.createPost(
      orgId,
      {
        date,
        // In-place update: keep the current state and leave the running
        // publish workflow alone.
        type: 'update',
        inter: root.intervalInDays ?? undefined,
        shortLink: false,
        tags: ((root as any).tags || []).map((t: any) => ({
          value: t.tag.name,
          label: t.tag.name,
        })),
        posts: [
          {
            integration,
            group: root.group,
            settings: mergedSettings,
            value,
          },
        ],
      } as any,
      creationMethod,
      allowedIntegrationIds,
      // Keep the group stable: a client may have the calendar open while the
      // post is updated out of band, and the calendar links posts by group.
      true
    );

    if (!output) {
      throw new BadRequestException('Failed to update the post');
    }

    return {
      postId: output.postId,
      publishDate: date,
    };
  }

  async separatePosts(content: string, len: number) {
    return this._openaiService.separatePosts(content, len);
  }

  async changeState(id: string, state: State, err?: any, body?: any) {
    return this._postRepository.changeState(id, state, err, body);
  }

  async recordPostError(id: string, err?: any, body?: any) {
    return this._postRepository.recordPostError(id, err, body);
  }

  // Scheduling a saved thread bypasses validatePosts. Check for a child
  // only when this channel cannot comment, so root-only posts still work.
  private async checkScheduledComments(
    orgId: string,
    id: string,
    integration: Pick<Integration, 'providerIdentifier' | 'scopes'>,
    allowedIntegrationIds?: string[]
  ) {
    const restriction = this._integrationManager
      .getSocialIntegration(integration.providerIdentifier)
      ?.commentRestriction?.(integration);
    if (!restriction) return;

    const root = await this._postRepository.getPost(
      id,
      false,
      orgId,
      true,
      allowedIntegrationIds
    );
    if (root?.childrenPost?.length) {
      throw new BadRequestException(restriction);
    }
  }

  async changePostStatus(
    orgId: string,
    id: string,
    status: 'draft' | 'schedule',
    allowedIntegrationIds?: string[]
  ) {
    const getPostById = await this._postRepository.getPostById(
      id,
      orgId,
      allowedIntegrationIds
    );
    if (
      !getPostById ||
      !isIntegrationAllowed(allowedIntegrationIds, getPostById.integrationId)
    ) {
      throw new BadRequestException('Post not found');
    }

    const previousState = getPostById.state;
    const state: State = status === 'draft' ? 'DRAFT' : 'QUEUE';
    if (state === 'QUEUE') {
      await this.checkScheduledComments(
        orgId,
        id,
        getPostById.integration,
        allowedIntegrationIds
      );
    }
    await this._postRepository.changeState(id, state);

    try {
      await this.startWorkflow(
        getPostById.integration.providerIdentifier.split('-')[0].toLowerCase(),
        getPostById.id,
        orgId,
        state
      );
    } catch (err) {
      if (previousState && previousState !== state) {
        try {
          await this._postRepository.changeState(id, previousState);
        } catch (revertErr) {
          this.logger.warn(
            `Failed to revert post ${id} state from ${state} to ${previousState}: ${
              revertErr instanceof Error ? revertErr.message : String(revertErr)
            }`
          );
        }
      }
      throw err;
    }

    return { id, state };
  }

  async changeDate(
    orgId: string,
    id: string,
    date: string,
    action: 'schedule' | 'update' = 'schedule',
    allowedIntegrationIds?: string[]
  ) {
    const getPostById = await this._postRepository.getPostById(
      id,
      orgId,
      allowedIntegrationIds
    );
    if (
      !getPostById ||
      !isIntegrationAllowed(allowedIntegrationIds, getPostById.integrationId)
    ) {
      throw new NotFoundException('Post not found');
    }
    const previousState = getPostById.state;
    const queued = getPostById.state === 'QUEUE';

    if (queued && action !== 'schedule') {
      // A due post may already be live while the provider confirms it. A
      // details-only edit must never replace that workflow and send it again.
      const now = dayjs();
      if (!dayjs(getPostById.publishDate).isAfter(now)) {
        throw new BadRequestException(
          'This post is already due. Check the channel before rescheduling.'
        );
      }
      if (!dayjs(date).isAfter(now)) {
        throw new BadRequestException(
          'A scheduled post must be moved to a future date'
        );
      }
    }

    // List the runs before writing the date. No other calendar edit or
    // waking worker may act on a date that could still be rolled back.
    const targetState: State = previousState === 'DRAFT' ? 'DRAFT' : 'QUEUE';
    if (action === 'schedule' && targetState === 'QUEUE') {
      await this.checkScheduledComments(
        orgId,
        id,
        getPostById.integration,
        allowedIntegrationIds
      );
    }
    const workflow =
      action === 'schedule' || queued
        ? await this.prepareWorkflow(
            getPostById.integration.providerIdentifier
              .split('-')[0]
              .toLowerCase(),
            getPostById.id,
            orgId,
            targetState,
            queued && action !== 'schedule'
              ? new Date(
                  Math.min(
                    getPostById.publishDate.getTime(),
                    dayjs(date).valueOf()
                  )
                )
              : undefined
          )
        : undefined;
    const newDate = await this._postRepository
      .changeDate(
        orgId,
        id,
        date,
        getPostById,
        action,
        allowedIntegrationIds,
        workflow?.start
      )
      .catch((error) => {
        if (error?.code === 'P2025') {
          throw new ConflictException(
            'The post changed. Refresh and try again.'
          );
        }
        throw error;
      });
    await workflow?.stopPrevious();
    return newDate;
  }

  async generatePostsDraft(orgId: string, body: CreateGeneratedPostsDto) {
    const getAllIntegrations = (
      await this._integrationService.getIntegrationsList(orgId)
    ).filter((f) => !f.disabled && f.providerIdentifier !== 'reddit');

    // const posts = chunk(body.posts, getAllIntegrations.length);
    const allDates = dayjs()
      .isoWeek(body.week)
      .year(body.year)
      .startOf('isoWeek');

    const dates = [...new Array(7)].map((_, i) => {
      return allDates.add(i, 'day').format('YYYY-MM-DD');
    });

    const findTime = (): string => {
      const totalMinutes = Math.floor(Math.random() * 144) * 10;

      // Convert total minutes to hours and minutes
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;

      // Format hours and minutes to always be two digits
      const formattedHours = hours.toString().padStart(2, '0');
      const formattedMinutes = minutes.toString().padStart(2, '0');
      const randomDate =
        shuffle(dates)[0] + 'T' + `${formattedHours}:${formattedMinutes}:00`;

      if (dayjs(randomDate).isBefore(dayjs())) {
        return findTime();
      }

      return randomDate;
    };

    for (const integration of getAllIntegrations) {
      for (const toPost of body.posts) {
        const group = makeId(10);
        const randomDate = findTime();

        await this.createPost(
          orgId,
          {
            type: 'draft',
            date: randomDate,
            order: '',
            shortLink: false,
            tags: [],
            posts: [
              {
                group,
                integration: {
                  id: integration.id,
                },
                settings: {
                  __type: integration.providerIdentifier as any,
                  title: '',
                  tags: [],
                  subreddit: [],
                },
                value: [
                  ...toPost.list.map((l) => ({
                    id: '',
                    content: l.post,
                    delay: 0,
                    image: [],
                  })),
                  {
                    id: '',
                    delay: 0,
                    content: `Check out the full story here:\n${
                      body.postId || body.url
                    }`,
                    image: [],
                  },
                ],
              },
            ],
          },
          'WEB'
        );
      }
    }
  }

  findAllExistingCategories() {
    return this._postRepository.findAllExistingCategories();
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._postRepository.findAllExistingTopicsOfCategory(category);
  }

  findPopularPosts(category: string, topic?: string) {
    return this._postRepository.findPopularPosts(category, topic);
  }

  async findFreeDateTime(
    orgId: string,
    integrationId?: string,
    allowedIntegrationIds?: string[]
  ) {
    if (!isIntegrationAllowed(allowedIntegrationIds, integrationId || null)) {
      throw new BadRequestException('Integration not found');
    }

    const findTimes = await this._integrationService.findFreeDateTime(
      orgId,
      integrationId,
      allowedIntegrationIds
    );
    return this.findFreeDateTimeRecursive(
      orgId,
      findTimes.length ? findTimes : [120, 400, 700],
      dayjs.utc().startOf('day'),
      0
    );
  }

  async createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._postRepository.createPopularPosts(post);
  }

  private async findFreeDateTimeRecursive(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs,
    daysChecked: number
  ): Promise<string> {
    // stop searching after a year so an empty times list can never recurse forever
    if (daysChecked > 365) {
      return date
        .clone()
        .add(times[0] || 0, 'minutes')
        .format('YYYY-MM-DDTHH:mm:00');
    }

    const list = await this._postRepository.getPostsCountsByDates(
      orgId,
      times,
      date
    );

    if (!list.length) {
      return this.findFreeDateTimeRecursive(
        orgId,
        times,
        date.add(1, 'day'),
        daysChecked + 1
      );
    }

    const num = list.reduce<null | number>((prev, curr) => {
      if (prev === null || prev > curr) {
        return curr;
      }
      return prev;
    }, null) as number;

    return date.clone().add(num, 'minutes').format('YYYY-MM-DDTHH:mm:00');
  }

  async getComments(previewId: string) {
    const posts = await this.getPostsRecursively(previewId, false);
    const comments = await this._postRepository.getCommentsForPosts(
      posts.map((p) => p.id)
    );

    return comments.map((comment) => ({
      id: comment.id,
      postId: comment.postId,
      parentId: comment.parentId,
      content: comment.content,
      anchorStart: comment.anchorStart,
      anchorEnd: comment.anchorEnd,
      anchorQuote: comment.anchorQuote,
      resolvedAt: comment.resolvedAt,
      createdAt: comment.createdAt,
      name: comment.userId
        ? [comment.user?.name, comment.user?.lastName]
            .filter(Boolean)
            .join(' ')
            .trim() || null
        : comment.displayName,
    }));
  }

  async createPublicComment(
    previewId: string,
    body: CreatePublicCommentDto,
    userId: string | null,
    ip: string,
    orgId?: string
  ) {
    const posts = await this.getPostsRecursively(previewId, false, orgId);
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }

    let post = body.postId ? posts.find((p) => p.id === body.postId) : posts[0];
    if (!post) {
      throw new BadRequestException('Post does not belong to this preview');
    }

    if (!userId) {
      if (!body.displayName?.trim()) {
        throw new BadRequestException('Name is required');
      }
      await this.verifyRecaptcha(body.recaptchaToken, ip);
    }

    const hasStart = typeof body.anchorStart === 'number';
    const hasEnd = typeof body.anchorEnd === 'number';
    if (hasStart !== hasEnd) {
      throw new BadRequestException('Both anchor offsets are required');
    }

    if (body.parentId) {
      const parent = await this._postRepository.getCommentById(body.parentId);
      if (!parent || !posts.some((p) => p.id === parent.postId)) {
        throw new BadRequestException('Parent comment not found');
      }
      if (parent.parentId) {
        throw new BadRequestException(
          'Replies can only be added to a root comment'
        );
      }
      if (hasStart || body.anchorQuote) {
        throw new BadRequestException('Replies cannot be anchored');
      }
      post = posts.find((p) => p.id === parent.postId)!;
    }

    if (hasStart) {
      const plainText = postContentPlainText(post.content);
      if (
        body.anchorStart! < 0 ||
        body.anchorStart! >= body.anchorEnd! ||
        body.anchorEnd! > plainText.length
      ) {
        throw new BadRequestException('Anchor is out of range');
      }
      if (
        body.anchorQuote !== plainText.slice(body.anchorStart!, body.anchorEnd!)
      ) {
        throw new BadRequestException('Anchor does not match the post text');
      }
    }

    return this._postRepository.createComment(
      post.organizationId,
      userId,
      post.id,
      body.content,
      {
        displayName: userId ? undefined : body.displayName!.trim(),
        parentId: body.parentId,
        anchorStart: hasStart ? body.anchorStart : undefined,
        anchorEnd: hasStart ? body.anchorEnd : undefined,
        anchorQuote: hasStart ? body.anchorQuote : undefined,
      }
    );
  }

  private async verifyRecaptcha(token: string | undefined, ip: string) {
    if (!process.env.RECAPTCHA_SECRET_KEY) {
      return;
    }

    if (!token) {
      throw new BadRequestException('Captcha verification failed');
    }

    const result = await (
      await fetch('https://www.google.com/recaptcha/api/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          secret: process.env.RECAPTCHA_SECRET_KEY,
          response: token,
          remoteip: ip,
        }),
      })
    ).json();

    if (!result?.success) {
      throw new BadRequestException('Captcha verification failed');
    }
  }

  async resolveComment(orgId: string, commentId: string, resolved: boolean) {
    const comment = await this._postRepository.getCommentById(commentId);
    if (!comment || comment.post.organizationId !== orgId) {
      throw new NotFoundException('Comment not found');
    }
    if (comment.parentId) {
      throw new BadRequestException('Only root comments can be resolved');
    }

    return this._postRepository.setCommentResolved(
      commentId,
      resolved ? new Date() : null
    );
  }

  // A comment anchored to a span of text keeps its quote but loses the
  // highlight once the span no longer reads the same on the new content.
  async detachStaleAnchors(posts: { id: string; content: string }[]) {
    for (const post of posts) {
      const anchored = await this._postRepository.getAnchoredCommentsForPost(
        post.id
      );
      if (!anchored.length) {
        continue;
      }

      const plainText = postContentPlainText(post.content);
      const stale = anchored
        .filter(
          (c) => c.anchorQuote !== plainText.slice(c.anchorStart!, c.anchorEnd!)
        )
        .map((c) => c.id);

      if (stale.length) {
        await this._postRepository.detachAnchorsForPost(post.id, stale);
      }
    }
  }

  getTags(orgId: string) {
    return this._postRepository.getTags(orgId);
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._postRepository.createTag(orgId, body);
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._postRepository.editTag(id, orgId, body);
  }

  deleteTag(id: string, orgId: string) {
    return this._postRepository.deleteTag(id, orgId);
  }
}
