import {
  AnalyticsData,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  readRefreshedTokens,
  RefreshedWithoutProfile,
} from '@gitroom/nestjs-libraries/integrations/token.refresh.errors';
import dayjs from 'dayjs';
import {
  BadBody,
  PostAnalyticsError,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { TikTokDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/tiktok.dto';
import { timer } from '@gitroom/helpers/utils/timer';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { createReadStream, statSync } from 'fs';
import { join, normalize } from 'node:path';
import type { Integration } from '@prisma/client';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { IntegrationCapabilities } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.capabilities';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';

const DEFAULT_TIKTOK_OAUTH_SCOPES = [
  'user.info.basic',
  'video.upload',
  'video.publish',
];

const TIKTOK_POST_ID_ARRAY_PATTERN =
  /("(?:publicaly|publicly)_available_post_id"\s*:\s*\[)([^\]]*)(\])/g;
const TIKTOK_MAX_UPLOAD_STATUS_POLLS = 27;
const TIKTOK_PUBLISH_COMPLETE_ID_POLLS = 3;
const TIKTOK_STATUS_POLL_INTERVAL_MS = 20_000;

export interface TikTokPublishStatusResult {
  status?: string;
  postIds: string[];
  raw: Record<string, any>;
}

export function normalizeTikTokProfileHandle(
  profile: string | null | undefined
): string {
  return (profile ?? '').trim().replace(/^@+/, '');
}

export function buildTikTokProfileUrl(
  profile: string | null | undefined
): string {
  const handle = normalizeTikTokProfileHandle(profile);
  return handle
    ? `https://www.tiktok.com/@${handle}`
    : 'https://www.tiktok.com/';
}

export function buildTikTokPostUrl(
  profile: string | null | undefined,
  postId: string,
  isPhoto = false
): string {
  const handle = normalizeTikTokProfileHandle(profile);
  const segment = isPhoto ? 'photo' : 'video';
  if (!handle) {
    return `https://www.tiktok.com/${segment}/${postId}`;
  }
  return `https://www.tiktok.com/@${handle}/${segment}/${postId}`;
}

export function parseTikTokPublishStatusText(
  rawBody: string
): TikTokPublishStatusResult {
  // Quote bare integer IDs before JSON.parse so 64-bit TikTok video IDs
  // (> Number.MAX_SAFE_INTEGER) are preserved as exact digit strings.
  const safeJson = rawBody.replace(
    TIKTOK_POST_ID_ARRAY_PATTERN,
    (_match, prefix: string, items: string, suffix: string) =>
      `${prefix}${items.replace(/(^|[\s,])(\d+)(?=[\s,]|$)/g, '$1"$2"')}${suffix}`
  );
  const parsed = JSON.parse(safeJson) as Record<string, any>;
  const rawIds =
    parsed?.data?.publicaly_available_post_id ??
    parsed?.data?.publicly_available_post_id;
  const postIds = Array.isArray(rawIds)
    ? rawIds
        .map((value: unknown) =>
          typeof value === 'string' || typeof value === 'number'
            ? String(value).trim()
            : ''
        )
        .filter((value: string) => /^\d+$/.test(value))
    : [];

  return {
    status: parsed?.data?.status,
    postIds,
    raw: parsed,
  };
}

function configuredTikTokScopes() {
  const configured = process.env.TIKTOK_OAUTH_SCOPES;
  if (!configured?.trim()) {
    return [...DEFAULT_TIKTOK_OAUTH_SCOPES];
  }

  const scopes = Array.from(
    new Set(
      configured
        .split(/[\s,]+/)
        .map((scope) => scope.trim())
        .filter(Boolean)
    )
  );
  return scopes.length > 0 ? scopes : [...DEFAULT_TIKTOK_OAUTH_SCOPES];
}

function tiktokUserInfoFields(scopes: string[]) {
  const fields = ['open_id', 'avatar_url', 'display_name', 'union_id'];
  if (scopes.includes('user.info.profile')) {
    fields.push('username');
  }
  return fields.join(',');
}

function canReadTikTokStats(scopes: string[]) {
  return scopes.includes('user.info.stats');
}

function canReadTikTokVideos(scopes: string[]) {
  return scopes.includes('video.list');
}

function isTikTokScopeError(err: unknown) {
  return (
    err instanceof BadBody &&
    /scope_not_authorized|scope_permission_missed/.test(
      JSON.stringify(err.details ?? [])
    )
  );
}

// What TikTok documents. Too short only costs an extra refresh, while too long
// means using a dead token.
const DEFAULT_TOKEN_LIFETIME = 2 * 60 * 60;

// Anything outside a minute to a year is not a believable answer.
const tokenLifetime = (expiresIn: unknown) => {
  const seconds = Math.floor(Number(expiresIn));
  return seconds >= 60 && seconds <= 365 * 24 * 60 * 60
    ? seconds
    : DEFAULT_TOKEN_LIFETIME;
};

@Rules(
  'TikTok can have one video or one picture or multiple pictures, it cannot be without an attachment'
)
export class TiktokProvider extends SocialAbstract implements SocialProvider {
  identifier = 'tiktok';
  name = 'Tiktok';
  isBetweenSteps = false;
  convertToJPEG = true;
  get scopes() {
    return configuredTikTokScopes();
  }
  override maxConcurrentJob = 10000;
  dto = TikTokDto;
  editor = 'normal' as const;
  maxLength() {
    return 2000;
  }

  override async checkValidity(
    items: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const [firstItems] = items ?? [];
    if ((firstItems?.length ?? 0) === 0) {
      return 'No video / images selected';
    }
    if (
      (firstItems?.length ?? 0) > 1 &&
      firstItems?.some((p) => (p?.path?.indexOf?.('mp4') ?? -1) > -1)
    ) {
      return 'Only pictures are supported when selecting multiple items';
    } else if (
      firstItems?.length !== 1 &&
      (firstItems?.[0]?.path?.indexOf?.('mp4') ?? -1) > -1
    ) {
      return 'You need one media';
    }
    return true;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body';
        value: string;
      }
    | undefined {
    // Authentication/Authorization errors - require re-authentication
    if (body.indexOf('access_token_invalid') > -1) {
      return {
        type: 'refresh-token' as const,
        value:
          'Access token invalid, please re-authenticate your TikTok account',
      };
    }

    if (body.indexOf('scope_not_authorized') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Missing required permissions, please re-authenticate with all scopes',
      };
    }

    if (body.indexOf('scope_permission_missed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Additional permissions required, please re-authenticate',
      };
    }

    // Rate limiting errors
    if (body.indexOf('rate_limit_exceeded') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok API rate limit exceeded, please try again later',
      };
    }

    if (body.indexOf('file_format_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'File format is invalid, please check video specifications',
      };
    }

    if (body.indexOf('app_version_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'In order to use the TikTok upload feature, you have to update your app to the latest version',
      };
    }

    if (body.indexOf('duration_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Video duration is invalid, please check video specifications',
      };
    }

    if (body.indexOf('frame_rate_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Video frame rate is invalid, please check video specifications',
      };
    }

    if (body.indexOf('video_pull_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Failed to pull video from URL, please check the URL',
      };
    }

    if (body.indexOf('photo_pull_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Failed to pull photo from URL, please check the URL',
      };
    }

    if (body.indexOf('spam_risk_user_banned_from_posting') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Account banned from posting, please check TikTok account status',
      };
    }

    if (body.indexOf('spam_risk_text') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok detected potential spam in the post text',
      };
    }

    if (body.indexOf('spam_risk_too_many_posts') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok says your daily post limit reached, please try again tomorrow',
      };
    }

    if (body.indexOf('spam_risk_too_many_pending_share') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok limits pending posts to 5 within any 24-hour period. Please check your TikTok inbox in the TikTok mobile app and try again after 24 hours.',
      };
    }

    if (body.indexOf('spam_risk_user_banned_from_posting') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Account banned from posting, please check TikTok account status',
      };
    }

    if (body.indexOf('spam_risk') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok detected potential spam',
      };
    }

    if (body.indexOf('reached_active_user_cap') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Daily active user quota reached, please try again later',
      };
    }

    if (
      body.indexOf('unaudited_client_can_only_post_to_private_accounts') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value: 'App not approved for public posting, contact support',
      };
    }

    if (body.indexOf('url_ownership_unverified') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'You have to upload the picture/video to Postiz when sending a URL',
      };
    }

    if (body.indexOf('privacy_level_option_mismatch') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Privacy level mismatch, please check privacy settings',
      };
    }

    // Content/Format validation errors
    if (body.indexOf('invalid_file_upload') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid file format or specifications not met',
      };
    }

    if (body.indexOf('invalid_params') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid request parameters, please check content format',
      };
    }

    // Server errors
    if (body.indexOf('internal') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'There is a problem with TikTok servers, please try again later',
      };
    }

    // Generic TikTok API errors
    if (body.indexOf('picture_size_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Video must be at least 720p, Picture must no exceed 1080p',
      };
    }

    if (body.indexOf('TikTok API error') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok API error, please try again',
      };
    }

    // Fall back to parent class error handling
    return undefined;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const value = {
      client_key: process.env.TIKTOK_CLIENT_ID!,
      client_secret: process.env.TIKTOK_CLIENT_SECRET!,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    };

    const { access_token, refresh_token, expires_in } =
      await readRefreshedTokens(
        await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          method: 'POST',
          body: new URLSearchParams(value).toString(),
        })
      );
    const scopes = this.scopes;
    const tokens = {
      refreshToken: refresh_token,
      expiresIn: tokenLifetime(expires_in),
      accessToken: access_token,
    };

    try {
      const {
        data: {
          user: { avatar_url, display_name, open_id, username },
        },
      } = await (
        await fetch(
          `https://open.tiktokapis.com/v2/user/info/?fields=${tiktokUserInfoFields(
            scopes
          )}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${access_token}`,
            },
          }
        )
      ).json();

      return {
        ...tokens,
        id: open_id.replace(/-/g, ''),
        name: display_name,
        picture: avatar_url || '',
        username: username,
      };
    } catch (err) {
      // TikTok has already replaced the refresh token we have stored.
      throw new RefreshedWithoutProfile({
        ...tokens,
        id: '',
        name: '',
        picture: '',
        username: '',
      });
    }
  }

  async generateAuthUrl() {
    const state = Math.random().toString(36).substring(2);
    const scopes = this.scopes;

    return {
      url:
        'https://www.tiktok.com/v2/auth/authorize/' +
        `?client_key=${process.env.TIKTOK_CLIENT_ID}` +
        `&redirect_uri=${encodeURIComponent(
          `${
            process?.env?.FRONTEND_URL?.indexOf('https') === -1
              ? 'https://redirectmeto.com/'
              : ''
          }${process?.env?.FRONTEND_URL}/integrations/social/tiktok`
        )}` +
        `&state=${state}` +
        `&response_type=code` +
        `&scope=${encodeURIComponent(scopes.join(','))}`,
      codeVerifier: state,
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const value = {
      client_key: process.env.TIKTOK_CLIENT_ID!,
      client_secret: process.env.TIKTOK_CLIENT_SECRET!,
      code: params.code,
      grant_type: 'authorization_code',
      code_verifier: params.codeVerifier,
      redirect_uri: `${
        process?.env?.FRONTEND_URL?.indexOf('https') === -1
          ? 'https://redirectmeto.com/'
          : ''
      }${process?.env?.FRONTEND_URL}/integrations/social/tiktok`,
    };

    const scopes = this.scopes;
    const { access_token, refresh_token, expires_in, scope } = await (
      await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        method: 'POST',
        body: new URLSearchParams(value).toString(),
      })
    ).json();

    this.checkScopes(scopes, scope);

    const {
      data: {
        user: { avatar_url, display_name, open_id, username },
      },
    } = await (
      await fetch(
        `https://open.tiktokapis.com/v2/user/info/?fields=${tiktokUserInfoFields(
          scopes
        )}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${access_token}`,
          },
        }
      )
    ).json();

    return {
      id: open_id.replace(/-/g, ''),
      name: display_name,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: tokenLifetime(expires_in),
      picture: avatar_url,
      username: username,
    };
  }

  async maxVideoLength(accessToken: string) {
    const {
      data: { max_video_post_duration_sec },
    } = await (
      await fetch(
        'https://open.tiktokapis.com/v2/post/publish/creator_info/query/',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`,
          },
        }
      )
    ).json();

    return {
      maxDurationSeconds: max_video_post_duration_sec,
    };
  }

  private async fetchTikTokPublishStatus(
    publishId: string,
    accessToken: string
  ): Promise<TikTokPublishStatusResult> {
    const response = await this.fetch(
      'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          publish_id: publishId,
        }),
      },
      '',
      0,
      true
    );
    const rawBody = await response.text();
    return parseTikTokPublishStatusText(rawBody);
  }

  async resolvePublishedPost(
    profile: string | null | undefined,
    publishId: string,
    accessToken: string,
    isPhoto = false
  ): Promise<{ id: string; url: string } | null> {
    const { status, postIds } = await this.fetchTikTokPublishStatus(
      publishId,
      accessToken
    );

    if (status === 'PUBLISH_COMPLETE' && postIds.length > 0) {
      const videoId = postIds[0];
      return {
        id: videoId,
        url: buildTikTokPostUrl(profile, videoId, isPhoto),
      };
    }

    return null;
  }

  private async uploadedVideoSuccess(
    profile: string | null | undefined,
    publishId: string,
    accessToken: string,
    isPhoto = false
  ): Promise<{ url: string; id: string }> {
    let publishCompletePollsWithoutId = 0;

    for (let i = 0; i < TIKTOK_MAX_UPLOAD_STATUS_POLLS; i++) {
      // ~9 minutes at 20s interval
      const { status, postIds, raw: post } =
        await this.fetchTikTokPublishStatus(publishId, accessToken);

      if (status === 'SEND_TO_USER_INBOX') {
        return {
          url: 'https://www.tiktok.com/messages?lang=en',
          id: 'missing',
        };
      }

      if (status === 'PUBLISH_COMPLETE') {
        if (postIds.length > 0) {
          const videoId = postIds[0];
          return {
            url: buildTikTokPostUrl(profile, videoId, isPhoto),
            id: videoId,
          };
        }

        publishCompletePollsWithoutId += 1;
        if (
          publishCompletePollsWithoutId <= TIKTOK_PUBLISH_COMPLETE_ID_POLLS &&
          i < TIKTOK_MAX_UPLOAD_STATUS_POLLS - 1
        ) {
          await timer(TIKTOK_STATUS_POLL_INTERVAL_MS);
          continue;
        }

        return {
          url: buildTikTokProfileUrl(profile),
          id: publishId,
        };
      }

      if (status === 'FAILED') {
        const handleError = this.handleErrors(JSON.stringify(post));
        throw new BadBody(
          'titok-error-upload',
          JSON.stringify(post),
          Buffer.from(JSON.stringify(post)),
          handleError?.value || ''
        );
      }

      await timer(TIKTOK_STATUS_POLL_INTERVAL_MS);
    }

    throw new BadBody(
      'titok-error-upload',
      JSON.stringify({}),
      Buffer.from(JSON.stringify({})),
      'TikTok refused to publish your post'
    );
  }

  private postingMethod(
    method: TikTokDto['content_posting_method'],
    isPhoto: boolean
  ): string {
    switch (method) {
      case 'UPLOAD':
        return isPhoto ? '/content/init/' : '/inbox/video/init/';
      case 'DIRECT_POST':
      default:
        return isPhoto ? '/content/init/' : '/video/init/';
    }
  }

  private buildTikokPostInfoBody(firstPost: PostDetails<TikTokDto>) {
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
    const method = firstPost?.settings?.content_posting_method;

    if (method === 'DIRECT_POST') {
      return {
        post_info: {
          ...(isPhoto && firstPost.settings.title
            ? { title: firstPost.settings.title.slice(0, 90) }
            : {}),
          ...(!isPhoto && firstPost.message
            ? { title: firstPost.message }
            : {}),
          ...(isPhoto ? { description: firstPost.message } : {}),
          privacy_level:
            firstPost.settings.privacy_level || 'PUBLIC_TO_EVERYONE',
          ...(isPhoto
            ? {}
            : { disable_duet: !this.assetBoolean(firstPost.settings.duet) }),
          disable_comment: !this.assetBoolean(firstPost.settings.comment),
          ...(isPhoto
            ? {}
            : {
                disable_stitch: !this.assetBoolean(firstPost.settings.stitch),
              }),
          ...(isPhoto
            ? {}
            : {
                is_aigc: this.assetBoolean(
                  firstPost.settings.video_made_with_ai
                ),
              }),
          brand_content_toggle: this.assetBoolean(
            firstPost.settings.brand_content_toggle
          ),
          brand_organic_toggle: this.assetBoolean(
            firstPost.settings.brand_organic_toggle
          ),
          ...(isPhoto
            ? {
                auto_add_music: firstPost.settings.autoAddMusic === 'yes',
              }
            : {}),
        },
      };
    }

    return {
      post_info: {
        ...(isPhoto && firstPost.settings.title
          ? { title: firstPost.settings.title }
          : {}),
        ...(!isPhoto && firstPost.message ? { title: firstPost.message } : {}),
        ...(isPhoto ? { description: firstPost.message } : {}),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // OLD PULL_FROM_URL IMPLEMENTATION (kept for when the TikTok PULL bug is fixed)
  // ---------------------------------------------------------------------------
  // private buildTikokSourceInfoBody(firstPost: PostDetails<TikTokDto>) {
  //   const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
  //
  //   if (isPhoto) {
  //     return {
  //       post_mode:
  //         firstPost?.settings?.content_posting_method === 'DIRECT_POST'
  //           ? 'DIRECT_POST'
  //           : 'MEDIA_UPLOAD',
  //       media_type: 'PHOTO',
  //       source_info: {
  //         source: 'PULL_FROM_URL',
  //         photo_cover_index: 0,
  //         photo_images: firstPost.media?.map((p) => p.path),
  //       },
  //     };
  //   }
  //
  //   return {
  //     source_info: {
  //       source: 'PULL_FROM_URL',
  //       video_url: firstPost?.media?.[0]?.path!,
  //       ...(firstPost?.media?.[0]?.thumbnailTimestamp!
  //         ? {
  //             video_cover_timestamp_ms:
  //               firstPost?.media?.[0]?.thumbnailTimestamp!,
  //           }
  //         : {}),
  //     },
  //   };
  // }
  //
  // async post(
  //   id: string,
  //   accessToken: string,
  //   postDetails: PostDetails<TikTokDto>[],
  //   integration: Integration
  // ): Promise<PostResponse[]> {
  //   const [firstPost] = postDetails;
  //   const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
  //
  //   console.log({
  //     ...this.buildTikokPostInfoBody(firstPost),
  //     ...this.buildTikokSourceInfoBody(firstPost),
  //   });
  //   const {
  //     data: { publish_id },
  //   } = await (
  //     await this.fetch(
  //       `https://open.tiktokapis.com/v2/post/publish${this.postingMethod(
  //         firstPost.settings.content_posting_method,
  //         !hasExtension(firstPost?.media?.[0]?.path, 'mp4')
  //       )}`,
  //       {
  //         method: 'POST',
  //         headers: {
  //           'Content-Type': 'application/json; charset=UTF-8',
  //           Authorization: `Bearer ${accessToken}`,
  //         },
  //         body: JSON.stringify({
  //           ...this.buildTikokPostInfoBody(firstPost),
  //           ...this.buildTikokSourceInfoBody(firstPost),
  //         }),
  //       }
  //     )
  //   ).json();
  //
  //   const { url, id: videoId } = await this.uploadedVideoSuccess(
  //     integration.profile!,
  //     publish_id,
  //     accessToken
  //   );
  //
  //   return [
  //     {
  //       id: firstPost.id,
  //       releaseURL: url,
  //       postId: String(videoId),
  //       status: 'success',
  //     },
  //   ];
  // }

  // ---------------------------------------------------------------------------
  // NEW FILE_UPLOAD IMPLEMENTATION (no PULL_FROM_URL for videos)
  // ---------------------------------------------------------------------------
  // TikTok requires chunk_size to be a whole MiB between 5 MiB and 64 MiB.
  // The final request may carry chunk_size plus the remainder, so count fixed
  // 10 MiB chunks with floor rather than declaring a tiny extra chunk. This
  // matches TikTok's FILE_UPLOAD contract and the upstream implementation.
  private static readonly TIKTOK_MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
  private static readonly TIKTOK_CHUNK_SIZE = 10 * 1024 * 1024;

  private tiktokChunkPlan(videoSize: number) {
    if (videoSize <= TiktokProvider.TIKTOK_MAX_SINGLE_CHUNK) {
      return { chunkSize: videoSize, totalChunkCount: 1 };
    }

    const chunkSize = TiktokProvider.TIKTOK_CHUNK_SIZE;
    return {
      chunkSize,
      totalChunkCount: Math.floor(videoSize / chunkSize),
    };
  }

  private tiktokLocalUploadPath(path: string) {
    const frontendUrl = process.env.FRONTEND_URL?.replace(/\/+$/, '');
    const uploadDirectory = process.env.UPLOAD_DIRECTORY;
    if (!frontendUrl || !uploadDirectory) {
      return null;
    }

    const localUploadsUrl = `${frontendUrl}/uploads/`;
    if (!path.startsWith(localUploadsUrl)) {
      return null;
    }

    const publicPath = decodeURIComponent(new URL(path).pathname).replace(
      /^\/uploads\//,
      ''
    );
    const uploadRoot = normalize(uploadDirectory);
    const resolvedPath = normalize(join(uploadRoot, publicPath));
    const uploadRootWithSlash = uploadRoot.endsWith('/')
      ? uploadRoot
      : `${uploadRoot}/`;

    return resolvedPath.startsWith(uploadRootWithSlash) ? resolvedPath : null;
  }

  // Resolves the total byte size of the media without loading it into memory:
  // a HEAD request for remote URLs, statSync for local files.
  private async tiktokMediaSize(path: string): Promise<number> {
    const localUploadPath = this.tiktokLocalUploadPath(path);
    if (localUploadPath) {
      return statSync(localUploadPath).size;
    }

    if (path.indexOf('http') === 0) {
      const dispatcher = getSsrfSafeDispatcher();
      const head = await fetch(path, {
        method: 'HEAD',
        dispatcher,
      } as any);
      const headLength = Number(head.headers.get('content-length'));
      if (head.ok && Number.isFinite(headLength) && headLength > 0) {
        return headLength;
      }

      // Some private object stores reject or omit metadata on a presigned HEAD
      // even though the same read-only signature authorizes GET. Probe one byte
      // and use Content-Range's total without downloading the video.
      const probe = await fetch(path, {
        headers: { Range: 'bytes=0-0' },
        dispatcher,
      } as any);
      const contentRange = probe.headers.get('content-range') || '';
      const rangeTotal = Number(contentRange.match(/\/(\d+)$/)?.[1]);
      if (
        probe.status === 206 &&
        Number.isFinite(rangeTotal) &&
        rangeTotal > 0
      ) {
        await probe.body?.cancel();
        return rangeTotal;
      }
      await probe.body?.cancel();

      throw new BadBody(
        'tiktok-error-upload',
        '{}',
        Buffer.from('{}'),
        'Could not determine the video size for TikTok upload'
      );
    }

    return statSync(path).size;
  }

  // Returns a streaming body for the [start, end] byte range of the media so we
  // never hold the whole file in memory: a ranged GET for remote URLs, a ranged
  // read stream for local files.
  private async tiktokChunkStream(
    path: string,
    start: number,
    end: number,
    videoSize: number
  ) {
    const localUploadPath = this.tiktokLocalUploadPath(path);
    if (localUploadPath) {
      return createReadStream(localUploadPath, { start, end });
    }

    if (path.indexOf('http') === 0) {
      const response = await fetch(path, {
        headers: { Range: `bytes=${start}-${end}` },
        dispatcher: getSsrfSafeDispatcher(),
      } as any);
      const expectedLength = end - start + 1;
      const responseLength = Number(response.headers.get('content-length'));
      const isWholeFile = start === 0 && expectedLength === videoSize;
      const statusMatchesRange = response.status === 206;
      const statusMatchesWholeFile = isWholeFile && response.status === 200;

      if (
        !response.ok ||
        (!statusMatchesRange && !statusMatchesWholeFile) ||
        (Number.isFinite(responseLength) && responseLength !== expectedLength)
      ) {
        throw new BadBody(
          'tiktok-error-upload',
          '{}',
          Buffer.from('{}'),
          'Could not read the requested video chunk for TikTok upload'
        );
      }

      return response.body;
    }

    return createReadStream(path, { start, end });
  }

  // Streams the video bytes to the upload_url returned by the init call.
  // We use the global fetch (not this.fetch) because chunked uploads answer
  // with 206 (Partial Content), which this.fetch would treat as an error.
  private async uploadTikTokVideoBytes(
    uploadUrl: string,
    path: string,
    videoSize: number,
    contentType: string
  ) {
    const { chunkSize, totalChunkCount } = this.tiktokChunkPlan(videoSize);

    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end =
        i === totalChunkCount - 1 ? videoSize - 1 : start + chunkSize - 1;
      const contentLength = end - start + 1;

      const body = await this.tiktokChunkStream(path, start, end, videoSize);

      const upload = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(contentLength),
          'Content-Range': `bytes ${start}-${end}/${videoSize}`,
        },
        body,
        // Required by undici when streaming a request body.
        duplex: 'half',
      } as any);

      if (
        upload.status !== 200 &&
        upload.status !== 201 &&
        upload.status !== 206
      ) {
        const text = await upload.text().catch(() => '{}');
        const handleError = this.handleErrors(text);
        throw new BadBody(
          'tiktok-error-upload',
          text,
          Buffer.from(text),
          handleError?.value || 'Failed to upload the video to TikTok'
        );
      }
    }
  }

  private buildTikokSourceInfoBody(
    firstPost: PostDetails<TikTokDto>,
    videoSize?: number
  ) {
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');

    // TikTok photo posts only support PULL_FROM_URL, there is no FILE_UPLOAD
    // path for photos, so this branch keeps pulling from the URL.
    if (isPhoto) {
      return {
        post_mode:
          firstPost?.settings?.content_posting_method === 'DIRECT_POST'
            ? 'DIRECT_POST'
            : 'MEDIA_UPLOAD',
        media_type: 'PHOTO',
        source_info: {
          source: 'PULL_FROM_URL',
          photo_cover_index: 0,
          photo_images: firstPost.media?.map((p) => p.path),
        },
      };
    }

    const { chunkSize, totalChunkCount } = this.tiktokChunkPlan(videoSize || 0);

    return {
      source_info: {
        source: 'FILE_UPLOAD',
        video_size: videoSize,
        chunk_size: chunkSize,
        total_chunk_count: totalChunkCount,
      },
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<TikTokDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
    const videoPath = firstPost?.media?.[0]?.path!;

    // For videos we only need the total size up front (HEAD / statSync) so we
    // can init the upload; the bytes themselves are streamed later, never fully
    // loaded into memory.
    const videoSize = isPhoto
      ? undefined
      : await this.tiktokMediaSize(videoPath);

    const {
      data: { publish_id, upload_url },
    } = await (
      await this.fetch(
        `https://open.tiktokapis.com/v2/post/publish${this.postingMethod(
          firstPost.settings.content_posting_method,
          isPhoto
        )}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            ...this.buildTikokPostInfoBody(firstPost),
            ...this.buildTikokSourceInfoBody(firstPost, videoSize),
          }),
        }
      )
    ).json();

    // Videos: stream the bytes to the upload_url returned by the init call.
    if (!isPhoto && upload_url && videoSize) {
      await this.uploadTikTokVideoBytes(
        upload_url,
        videoPath,
        videoSize,
        'video/mp4'
      );
    }

    const { url, id: videoId } = await this.uploadedVideoSuccess(
      integration.profile,
      publish_id,
      accessToken,
      isPhoto
    );

    return [
      {
        id: firstPost.id,
        releaseURL: url,
        postId: String(videoId),
        status: 'success',
      },
    ];
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');
    const scopes = this.scopes;
    const result: AnalyticsData[] = [];

    try {
      if (canReadTikTokStats(scopes)) {
        // Get user stats (follower_count, following_count, likes_count, video_count)
        const userStatsResponse = await this.fetch(
          'https://open.tiktokapis.com/v2/user/info/?fields=follower_count,following_count,likes_count,video_count',
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        );

        const userStatsData = await userStatsResponse.json();
        const userStats = userStatsData?.data?.user;

        if (userStats) {
          if (userStats.follower_count !== undefined) {
            result.push({
              label: 'Followers',
              percentageChange: 0,
              data: [{ total: String(userStats.follower_count), date: today }],
            });
          }

          if (userStats.following_count !== undefined) {
            result.push({
              label: 'Following',
              percentageChange: 0,
              data: [{ total: String(userStats.following_count), date: today }],
            });
          }

          if (userStats.likes_count !== undefined) {
            result.push({
              label: 'Total Likes',
              percentageChange: 0,
              data: [{ total: String(userStats.likes_count), date: today }],
            });
          }

          if (userStats.video_count !== undefined) {
            result.push({
              label: 'Videos',
              percentageChange: 0,
              data: [{ total: String(userStats.video_count), date: today }],
            });
          }
        }
      }

      if (!canReadTikTokVideos(scopes)) {
        return result;
      }

      // Get recent videos and aggregate their stats
      const videoListResponse = await this.fetch(
        'https://open.tiktokapis.com/v2/video/list/?fields=id',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ max_count: 20 }),
        }
      );

      const videoListData = await videoListResponse.json();
      const videos = videoListData?.data?.videos;

      if (videos && videos.length > 0) {
        const videoIds = videos.map((v: { id: string }) => v.id);

        // Query video details to get engagement metrics
        const videoQueryResponse = await this.fetch(
          'https://open.tiktokapis.com/v2/video/query/?fields=id,like_count,comment_count,share_count,view_count',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({
              filters: { video_ids: videoIds },
            }),
          }
        );

        const videoQueryData = await videoQueryResponse.json();
        const videoDetails = videoQueryData?.data?.videos;

        if (videoDetails && videoDetails.length > 0) {
          let totalViews = 0;
          let totalLikes = 0;
          let totalComments = 0;
          let totalShares = 0;

          for (const video of videoDetails) {
            totalViews += video.view_count || 0;
            totalLikes += video.like_count || 0;
            totalComments += video.comment_count || 0;
            totalShares += video.share_count || 0;
          }

          result.push({
            label: 'Views',
            percentageChange: 0,
            data: [{ total: String(totalViews), date: today }],
          });

          result.push({
            label: 'Recent Likes',
            percentageChange: 0,
            data: [{ total: String(totalLikes), date: today }],
          });

          result.push({
            label: 'Recent Comments',
            percentageChange: 0,
            data: [{ total: String(totalComments), date: today }],
          });

          result.push({
            label: 'Recent Shares',
            percentageChange: 0,
            data: [{ total: String(totalShares), date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      console.error('Error fetching TikTok analytics:', err);
      return [];
    }
  }

  async missing(
    id: string,
    accessToken: string
  ): Promise<{ id: string; url: string }[]> {
    if (!canReadTikTokVideos(this.scopes)) {
      return [];
    }

    try {
      const videoListResponse = await this.fetch(
        'https://open.tiktokapis.com/v2/video/list/?fields=id,cover_image_url,title',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ max_count: 20 }),
        }
      );

      const videoListData = await videoListResponse.json();
      const videos = videoListData?.data?.videos;

      if (!videos || videos.length === 0) {
        return [];
      }

      return videos.map((v: { id: string; cover_image_url: string }) => ({
        id: String(v.id),
        url: v.cover_image_url,
      }));
    } catch (err) {
      console.error('Error fetching TikTok missing content:', err);
      return [];
    }
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number
  ): Promise<AnalyticsData[]> {
    if (!canReadTikTokVideos(this.scopes)) {
      throw new PostAnalyticsError('missing_permission', ['video.list']);
    }

    const today = dayjs().format('YYYY-MM-DD');

    if (/^[vp]_pub_/i.test(postId)) {
      const status = await this.fetchTikTokPublishStatus(postId, accessToken);
      const resolvedId = status.postIds[0];

      if (!resolvedId) {
        // Still processing, waiting in the creator's inbox, or failed.
        if (status.status && status.status !== 'PUBLISH_COMPLETE') {
          throw new PostAnalyticsError('not_published');
        }
        return [];
      }

      postId = resolvedId;
    }

    try {
      // Query video details using the video ID
      const response = await this.fetch(
        'https://open.tiktokapis.com/v2/video/query/?fields=id,like_count,comment_count,share_count,view_count',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            filters: {
              video_ids: [postId],
            },
          }),
        }
      );

      const data = await response.json();
      const video = data?.data?.videos?.[0];

      if (!video) {
        return [];
      }

      const result: AnalyticsData[] = [];

      if (video.view_count !== undefined) {
        result.push({
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(video.view_count), date: today }],
        });
      }

      if (video.like_count !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(video.like_count), date: today }],
        });
      }

      if (video.comment_count !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(video.comment_count), date: today }],
        });
      }

      if (video.share_count !== undefined) {
        result.push({
          label: 'Shares',
          percentageChange: 0,
          data: [{ total: String(video.share_count), date: today }],
        });
      }

      return result;
    } catch (err) {
      // The configured scopes only say what we ask for now. An account connected
      // before video.list was added is only found out when TikTok rejects it.
      if (isTikTokScopeError(err)) {
        throw new PostAnalyticsError('missing_permission', ['video.list']);
      }
      throw err;
    }
  }

  capabilities(): IntegrationCapabilities {
    return {
      identifier: 'tiktok',
      textMaxChars: 2000,
      textMaxCharsPremium: null,
      titleMaxChars: 90,
      mediaKinds: ['text', 'image', 'video', 'photo_carousel'],
      maxImages: null,
      maxImageBytes: null,
      maxVideoSeconds: null,
      maxVideoSecondsDynamic: true,
      aspectRatios: [],
      allowedExtensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4'],
      flags: [],
      textFormat: 'plain',
      notes:
        'max_video_post_duration_sec fetched per creator from TikTok creator-info; PHOTO mode supports photo_images carousel; .mp4 routes to video upload, others to PHOTO content (tiktok.provider.ts:461,511,549); allowed extensions enforced by MediaDto ValidUrlExtension (libraries/helpers/src/utils/valid.url.path.ts:11-16)',
    };
  }
}
