import type { Integration } from '@prisma/client';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import type { TikTokDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/tiktok.dto';
import * as timerModule from '@gitroom/helpers/utils/timer';
import {
  PostAnalyticsError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  buildTikTokPostUrl,
  parseTikTokPublishStatusText,
  TiktokProvider,
} from './tiktok.provider';

const ORIGINAL_ENV = process.env;

function authScopes(url: string) {
  const encodedScopes = new URL(url).searchParams.get('scope');
  return encodedScopes?.split(',') ?? [];
}

function jsonResponse(body: unknown) {
  return {
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function textResponse(rawText: string) {
  return {
    text: async () => rawText,
  } as Response;
}

describe('TiktokProvider OAuth scopes', () => {
  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      FRONTEND_URL: 'https://postiz.example',
      TIKTOK_CLIENT_ID: 'client-id',
      TIKTOK_CLIENT_SECRET: 'client-secret',
    };
    delete process.env.TIKTOK_OAUTH_SCOPES;
    jest.restoreAllMocks();
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  it('uses a minimal posting scope list by default', async () => {
    const provider = new TiktokProvider();

    const auth = await provider.generateAuthUrl();

    expect(authScopes(auth.url)).toEqual([
      'user.info.basic',
      'video.upload',
      'video.publish',
    ]);
    expect(auth.url).not.toContain('video.list');
    expect(auth.url).not.toContain('user.info.profile');
    expect(auth.url).not.toContain('user.info.stats');
  });

  it('parses configured scopes with comma or space separators and de-duplicates them', async () => {
    process.env.TIKTOK_OAUTH_SCOPES =
      ' user.info.basic video.upload,video.publish user.info.profile user.info.profile ';
    const provider = new TiktokProvider();

    const auth = await provider.generateAuthUrl();

    expect(authScopes(auth.url)).toEqual([
      'user.info.basic',
      'video.upload',
      'video.publish',
      'user.info.profile',
    ]);
  });

  it('disables optional TikTok read features when read scopes are not configured', async () => {
    const provider = new TiktokProvider();
    const fetchSpy = jest.spyOn(provider, 'fetch');

    await expect(
      provider.analytics('integration-id', 'access-token', 0)
    ).resolves.toEqual([]);
    await expect(
      provider.missing('integration-id', 'access-token')
    ).resolves.toEqual([]);
    await expect(
      provider.postAnalytics('integration-id', 'access-token', 'video-id', 0)
    ).rejects.toMatchObject({
      status: 'missing_permission',
      missingScopes: ['video.list'],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps TikTok analytics reads available when optional read scopes are configured', async () => {
    process.env.TIKTOK_OAUTH_SCOPES =
      'user.info.basic,video.upload,video.publish,user.info.stats,video.list';
    const provider = new TiktokProvider();
    const fetchSpy = jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            user: {
              follower_count: 10,
              following_count: 5,
              likes_count: 20,
              video_count: 2,
            },
          },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            videos: [{ id: 'video-1' }],
          },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            videos: [
              {
                id: 'video-1',
                like_count: 7,
                comment_count: 3,
                share_count: 2,
                view_count: 50,
              },
            ],
          },
        })
      );

    const result = await provider.analytics(
      'integration-id',
      'access-token',
      0
    );

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/user/info/');
    expect(String(fetchSpy.mock.calls[1][0])).toContain('/video/list/');
    expect(String(fetchSpy.mock.calls[2][0])).toContain('/video/query/');
    expect(result.map((entry) => entry.label)).toEqual([
      'Followers',
      'Following',
      'Total Likes',
      'Videos',
      'Views',
      'Recent Likes',
      'Recent Comments',
      'Recent Shares',
    ]);
  });

  it('validates callback scopes against the same resolved scope list', async () => {
    const provider = new TiktokProvider();
    const checkScopes = jest.spyOn(provider, 'checkScopes');
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: 'access-token',
          refresh_token: 'refresh-token',
          scope: 'user.info.basic,video.upload,video.publish',
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            user: {
              avatar_url: 'https://avatar.example/tiktok.png',
              display_name: 'Tik User',
              open_id: 'open-id',
            },
          },
        })
      );

    const result = await provider.authenticate({
      code: 'code',
      codeVerifier: 'verifier',
    });

    expect(checkScopes).toHaveBeenCalledWith(
      ['user.info.basic', 'video.upload', 'video.publish'],
      'user.info.basic,video.upload,video.publish'
    );
    expect(String(fetchMock.mock.calls[1][0])).toContain(
      'fields=open_id,avatar_url,display_name,union_id'
    );
    expect(String(fetchMock.mock.calls[1][0])).not.toContain('username');
    expect(result).toMatchObject({
      id: 'openid',
      name: 'Tik User',
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
    });
    expect(result.username).toBeUndefined();
  });

  it.each([
    [3600, 3600],
    ['86400', 86400],
    [undefined, 7200],
    [null, 7200],
    [0, 7200],
    [-5, 7200],
    ['soon', 7200],
    [true, 7200],
    [1e20, 7200],
  ])(
    'turns an expires_in of %p into a token lifetime of %i seconds',
    async (expires_in, lifetime) => {
      const provider = new TiktokProvider();
      const answers = () =>
        jest
          .spyOn(global, 'fetch')
          .mockResolvedValueOnce(
            jsonResponse({
              access_token: 'access-token',
              refresh_token: 'refresh-token',
              scope: 'user.info.basic,video.upload,video.publish',
              expires_in,
            })
          )
          .mockResolvedValueOnce(
            jsonResponse({ data: { user: { open_id: 'open-id' } } })
          );

      answers();
      await expect(
        provider.authenticate({ code: 'code', codeVerifier: 'verifier' })
      ).resolves.toMatchObject({ expiresIn: lifetime });

      answers();
      await expect(provider.refreshToken('old')).resolves.toMatchObject({
        refreshToken: 'refresh-token',
        expiresIn: lifetime,
      });
    }
  );

  it('requests username only when the profile scope is configured', async () => {
    process.env.TIKTOK_OAUTH_SCOPES =
      'user.info.basic,video.upload,video.publish,user.info.profile';
    const provider = new TiktokProvider();
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: 'access-token',
          refresh_token: 'refresh-token',
          scope: 'user.info.basic,video.upload,video.publish,user.info.profile',
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            user: {
              avatar_url: 'https://avatar.example/tiktok.png',
              display_name: 'Tik User',
              open_id: 'open-id',
              username: 'tikuser',
            },
          },
        })
      );

    const result = await provider.authenticate({
      code: 'code',
      codeVerifier: 'verifier',
    });

    expect(String(fetchMock.mock.calls[1][0])).toContain('username');
    expect(result.username).toBe('tikuser');
  });

  it('rejects callback scopes missing a configured requested scope', () => {
    process.env.TIKTOK_OAUTH_SCOPES =
      'user.info.basic,video.upload,video.publish,user.info.profile';
    const provider = new TiktokProvider();

    let thrown: unknown;
    try {
      provider.checkScopes(
        provider.scopes,
        'user.info.basic,video.upload,video.publish'
      );
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toMatchObject({
      message:
        'Not enough scopes, when choosing a provider, please add all the scopes',
    });
  });

  it('resolves first-party local upload URLs to local files for chunked uploads', () => {
    process.env.FRONTEND_URL = 'https://postiz.example';
    process.env.UPLOAD_DIRECTORY = '/uploads';
    const provider = new TiktokProvider();

    expect(
      (provider as any).localUploadPath(
        'https://postiz.example/uploads/2026/07/02/video.mp4'
      )
    ).toBe('/uploads/2026/07/02/video.mp4');
  });

  it('uses HEAD content-length for remote TikTok media size', async () => {
    const provider = new TiktokProvider();
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        headers: { 'content-length': '123456' },
      })
    );

    await expect(
      (provider as any).tiktokMediaSize('https://media.example/video.mp4')
    ).resolves.toBe(123456);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'HEAD' });
  });

  it('falls back to a one-byte range GET when presigned HEAD is rejected', async () => {
    const provider = new TiktokProvider();
    const cancel = jest.fn().mockResolvedValue(undefined);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(null, {
          status: 401,
          headers: { 'content-length': '219' },
        })
      )
      .mockResolvedValueOnce({
        status: 206,
        headers: new Headers({
          'content-length': '1',
          'content-range': 'bytes 0-0/987654',
        }),
        body: { cancel },
      } as any);

    await expect(
      (provider as any).tiktokMediaSize('https://media.example/video.mp4')
    ).resolves.toBe(987654);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      headers: { Range: 'bytes=0-0' },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('rejects remote TikTok media without valid HEAD or range size metadata', async () => {
    const provider = new TiktokProvider();
    const cancel = jest.fn().mockResolvedValue(undefined);
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce({
        status: 200,
        headers: new Headers({ 'content-length': '1' }),
        body: { cancel },
      } as any);

    await expect(
      (provider as any).tiktokMediaSize('https://media.example/video.mp4')
    ).rejects.toMatchObject({
      message: 'Could not determine the video size for TikTok upload',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    [64 * 1024 * 1024, 64 * 1024 * 1024, 1],
    [65 * 1024 * 1024, 10 * 1024 * 1024, 6],
    [75_064_653, 10 * 1024 * 1024, 7],
    [257_114_803, 10 * 1024 * 1024, 24],
    [128 * 1024 * 1024, 10 * 1024 * 1024, 12],
    [128 * 1024 * 1024 + 1, 10 * 1024 * 1024, 12],
  ])(
    'plans TikTok-compatible fixed-MiB chunks for %i bytes',
    (videoSize, chunkSize, totalChunkCount) => {
      const provider = new TiktokProvider();
      const plan = (provider as any).tiktokChunkPlan(videoSize);

      expect(plan).toEqual({ chunkSize, totalChunkCount });
      const finalChunkSize = videoSize - chunkSize * (totalChunkCount - 1);
      expect(chunkSize % (1024 * 1024)).toBe(0);
      expect(chunkSize).toBeGreaterThanOrEqual(5 * 1024 * 1024);
      expect(chunkSize).toBeLessThanOrEqual(64 * 1024 * 1024);
      expect(finalChunkSize).toBeGreaterThanOrEqual(5 * 1024 * 1024);
      expect(finalChunkSize).toBeLessThanOrEqual(64 * 1024 * 1024);
    }
  );
});

describe('TiktokProvider video ID parsing and follow-up resolution', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  it('parses 64-bit numeric TikTok video IDs as exact strings without IEEE-754 rounding', () => {
    // 7482910384756192519 exceeds Number.MAX_SAFE_INTEGER and JSON.parse rounds it to 7482910384756193000
    const raw =
      '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7482910384756192519]},"error":{"code":"ok"}}';

    const parsed = parseTikTokPublishStatusText(raw);

    expect(parsed.status).toBe('PUBLISH_COMPLETE');
    expect(parsed.postIds).toEqual(['7482910384756192519']);
    expect(buildTikTokPostUrl('@creatorhandle', parsed.postIds[0], false)).toBe(
      'https://www.tiktok.com/@creatorhandle/video/7482910384756192519'
    );
  });

  it('handles quoted string IDs, multiple IDs, and empty/missing ID arrays safely', () => {
    expect(
      parseTikTokPublishStatusText(
        '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":["7482910384756192519", 7482910384756192521]}}'
      ).postIds
    ).toEqual(['7482910384756192519', '7482910384756192521']);

    expect(
      parseTikTokPublishStatusText(
        '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[]}}'
      ).postIds
    ).toEqual([]);

    expect(
      parseTikTokPublishStatusText('{"data":{"status":"PUBLISH_COMPLETE"}}')
        .postIds
    ).toEqual([]);
  });

  it('retries bounded grace polls when PUBLISH_COMPLETE arrives before the video ID is populated', async () => {
    const provider = new TiktokProvider();
    jest.spyOn(timerModule, 'timer').mockResolvedValue(undefined);
    const fetchSpy = jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        textResponse('{"data":{"status":"PUBLISH_COMPLETE"}}')
      )
      .mockResolvedValueOnce(
        textResponse(
          '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[]}}'
        )
      )
      .mockResolvedValueOnce(
        textResponse(
          '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7482910384756192519]}}'
        )
      );

    const result = await (provider as any).uploadedVideoSuccess(
      'creatorhandle',
      'v_pub_file~v2-1.abc',
      'access-token',
      false
    );

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(result).toEqual({
      id: '7482910384756192519',
      url: 'https://www.tiktok.com/@creatorhandle/video/7482910384756192519',
    });
  });

  it('falls back cleanly to profile URL and publishId after grace polls are exhausted', async () => {
    const provider = new TiktokProvider();
    jest.spyOn(timerModule, 'timer').mockResolvedValue(undefined);
    const fetchSpy = jest
      .spyOn(provider, 'fetch')
      .mockResolvedValue(
        textResponse(
          '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[]}}'
        )
      );

    const result = await (provider as any).uploadedVideoSuccess(
      'creatorhandle',
      'v_pub_file~v2-1.abc',
      'access-token',
      false
    );

    // 1 initial PUBLISH_COMPLETE poll + 3 bounded grace polls = 4 total calls
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(result).toEqual({
      id: 'v_pub_file~v2-1.abc',
      url: 'https://www.tiktok.com/@creatorhandle',
    });
  });

  it('resolvePublishedPost returns exact video ID and photo/video URL when available', async () => {
    const provider = new TiktokProvider();
    jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        textResponse('{"data":{"status":"PUBLISH_COMPLETE"}}')
      )
      .mockResolvedValueOnce(
        textResponse(
          '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7482910384756192519]}}'
        )
      );

    await expect(
      provider.resolvePublishedPost(
        'creatorhandle',
        'v_pub_file~v2-1.abc',
        'access-token',
        false
      )
    ).resolves.toBeNull();

    await expect(
      provider.resolvePublishedPost(
        'creatorhandle',
        'v_pub_file~v2-1.abc',
        'access-token',
        true
      )
    ).resolves.toEqual({
      id: '7482910384756192519',
      url: 'https://www.tiktok.com/@creatorhandle/photo/7482910384756192519',
    });
  });

  it.each([
    ['scope_not_authorized', 401],
    ['scope_permission_missed', 400],
  ])(
    'reports missing_permission when TikTok rejects the account with %s',
    async (code, status) => {
      process.env.TIKTOK_OAUTH_SCOPES = 'user.info.basic,video.list';
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(
          new Response(JSON.stringify({ error: { code } }), { status })
        );

      const error = await new TiktokProvider()
        .postAnalytics('id', 'token', '123', 0)
        .catch((err) => err);
      expect(error).toBeInstanceOf(PostAnalyticsError);
      expect(error).toMatchObject({
        status: 'missing_permission',
        missingScopes: ['video.list'],
      });
    }
  );

  it('lets an invalid token reach the refresh logic from postAnalytics', async () => {
    process.env.TIKTOK_OAUTH_SCOPES = 'user.info.basic,video.list';
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: 'access_token_invalid' } }),
          { status: 401 }
        )
      );

    await expect(
      new TiktokProvider().postAnalytics('id', 'token', '123', 0)
    ).rejects.toBeInstanceOf(RefreshToken);
  });

  it('separates unpublished TikTok posts from published ones without a public ID', async () => {
    process.env.TIKTOK_OAUTH_SCOPES = 'user.info.basic,video.list';
    const provider = new TiktokProvider();
    jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        textResponse('{"data":{"status":"PROCESSING_UPLOAD"}}')
      )
      .mockResolvedValueOnce(
        textResponse('{"data":{"status":"PUBLISH_COMPLETE"}}')
      );

    await expect(
      provider.postAnalytics('id', 'token', 'v_pub_file~v2-1.abc', 0)
    ).rejects.toMatchObject({ status: 'not_published' });
    await expect(
      provider.postAnalytics('id', 'token', 'v_pub_file~v2-1.abc', 0)
    ).resolves.toEqual([]);
  });

  it('resolves v_pub_file publish IDs in postAnalytics without rounding 64-bit video IDs', async () => {
    process.env.TIKTOK_OAUTH_SCOPES =
      'user.info.basic,video.upload,video.publish,video.list';
    const provider = new TiktokProvider();
    const fetchSpy = jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        textResponse(
          '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7482910384756192519]}}'
        )
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            videos: [
              {
                id: '7482910384756192519',
                view_count: 100,
              },
            ],
          },
        })
      );

    const metrics = await provider.postAnalytics(
      'integration-id',
      'access-token',
      'v_pub_file~v2-1.abc',
      0
    );

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1][1]?.body).toBe(
      JSON.stringify({ filters: { video_ids: ['7482910384756192519'] } })
    );
    expect(metrics).toHaveLength(1);
    expect(metrics[0].label).toBe('Views');
  });
});

describe('TikTok pending uploads', () => {
  const integration = { profile: '@creator' } as Integration;
  const source = 'https://media.example/video.mp4';

  beforeEach(() => {
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('Unexpected request'));
    jest.spyOn(timerModule, 'timer').mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('submits a photo once and resolves the exact public ID after moderation', async () => {
    const provider = new TiktokProvider();
    const request = jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({ data: { publish_id: 'p_pub_url~1' } })
      )
      .mockRejectedValueOnce(new Error('Temporary status failure'))
      .mockResolvedValueOnce(
        jsonResponse({ data: { status: 'PUBLISH_COMPLETE' } })
      )
      .mockResolvedValueOnce(
        textResponse(
          '{"data":{"status":"PUBLISH_COMPLETE","publicly_available_post_id":[7482910384756192519]}}'
        )
      );
    const [queued] = await provider.postPending(
      'user',
      'token',
      [
        {
          id: 'local',
          message: 'Photo',
          media: [{ type: 'image', path: 'https://media.example/photo.jpg' }],
          settings: { content_posting_method: 'DIRECT_POST' } as TikTokDto,
        },
      ],
      integration
    );
    expect(queued.status).toBe('pending');
    expect(request).toHaveBeenCalledTimes(1);
    await expect(
      provider.checkPostStatus('token', queued.pendingData, integration)
    ).resolves.toEqual({ status: 'pending', pendingData: queued.pendingData });
    const moderation = await provider.checkPostStatus(
      'token',
      queued.pendingData,
      integration
    );
    expect(moderation).toEqual({
      status: 'completed',
      postId: 'p_pub_url~1',
      releaseURL: 'https://www.tiktok.com/@creator',
      releaseLookup: { isPhoto: true },
    });
    await expect(
      provider.resolveReleaseId('token', 'p_pub_url~1', integration, {}, '')
    ).resolves.toEqual({
      postId: '7482910384756192519',
      releaseURL: 'https://www.tiktok.com/@creator/photo/7482910384756192519',
    });
    expect(
      request.mock.calls.filter(([url]) => url.includes('/init/'))
    ).toHaveLength(1);
  });

  it('resolves a draft using the publish ID in the TikTok inbox link', async () => {
    const provider = new TiktokProvider();
    const request = jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({ data: { status: 'SEND_TO_USER_INBOX' } })
      )
      .mockResolvedValueOnce(
        textResponse(
          '{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7482910384756192519]}}'
        )
      );
    const inbox = await provider.checkPostStatus(
      'token',
      { publishId: 'v_inbox_file~1' },
      integration
    );
    if (inbox.status !== 'completed')
      throw new Error('Expected inbox delivery');
    expect(inbox.postId).toBe('missing');
    expect(inbox.releaseLookup).toBeUndefined();
    await expect(
      provider.resolveReleaseId(
        'token',
        inbox.postId,
        integration,
        { privacy_level: 'SELF_ONLY' },
        inbox.releaseURL
      )
    ).resolves.toEqual({
      postId: '7482910384756192519',
      releaseURL: 'https://www.tiktok.com/@creator/video/7482910384756192519',
    });
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({
      publish_id: 'v_inbox_file~1',
    });
  });

  it('logs only the status for a draft still in the inbox', async () => {
    const provider = new TiktokProvider();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(provider, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        data: { status: 'SEND_TO_USER_INBOX', details: 'private data' },
      })
    );
    await expect(
      provider.resolveReleaseId(
        'token',
        'missing',
        integration,
        {},
        'https://www.tiktok.com/inbox#v_inbox_file~1'
      )
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      'TikTok inbox upload v_inbox_file~1 status: SEND_TO_USER_INBOX'
    );
  });

  it('opens local byte ranges before upload and rejects a missing file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'postiz-tiktok-'));
    const frontend = 'https://postiz.example';
    const file = join(directory, 'clip.mp4');
    const provider = new TiktokProvider();
    process.env = {
      ...ORIGINAL_ENV,
      FRONTEND_URL: frontend,
      UPLOAD_DIRECTORY: directory,
    };
    try {
      writeFileSync(file, 'abcd');
      for (const path of [file, frontend + '/uploads/clip.mp4']) {
        const { body } = await (provider as any).tiktokChunkStream(
          path,
          1,
          2,
          4
        );
        expect(body.pending).toBe(false);
        await expect(text(body)).resolves.toBe('bc');
      }
      await expect(
        (provider as any).tiktokChunkStream(
          frontend + '/uploads/missing.mp4',
          1,
          2,
          4
        )
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      process.env = ORIGINAL_ENV;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('skips status reads for a direct private post after publishing', async () => {
    const provider = new TiktokProvider();
    await expect(
      provider.resolveReleaseId(
        'token',
        'v_pub_file~1',
        integration,
        { privacy_level: 'SELF_ONLY' },
        ''
      )
    ).resolves.toEqual({ unavailable: true });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('reopens the source for a failed upload without reinitializing the post', async () => {
    const provider = new TiktokProvider();
    const uploadUrl = 'https://upload.example/file';
    const request = jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(
        new Response('file', { headers: { 'content-length': '4' } })
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        new Response('file', {
          status: 206,
          headers: { 'content-range': 'bytes 0-3/4' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    await (provider as any).uploadTikTokVideoBytes(
      uploadUrl,
      source,
      4,
      'video/mp4'
    );
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      source,
      uploadUrl,
      source,
      uploadUrl,
    ]);
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(request.mock.calls[2][1]?.headers).toMatchObject({
      Range: 'bytes=0-3',
    });
    expect(request.mock.calls[3][1]?.headers).toMatchObject({
      'Content-Range': 'bytes 0-3/4',
    });
  });

  it.each([
    [200, '4', ''],
    [206, '2', 'bytes 0-1/4'],
    [206, '3', 'bytes 1-2/4'],
  ] as const)(
    'rejects inconsistent media ranges (%i, %s, %s)',
    async (status, size, range) => {
      const provider = new TiktokProvider();
      jest.mocked(global.fetch).mockResolvedValueOnce(
        new Response('xx', {
          status,
          headers: { 'content-length': size, 'content-range': range },
        })
      );
      await expect(
        (provider as any).tiktokChunkStream(source, 1, 2, 4)
      ).rejects.toThrow(/requested byte range/);
    }
  );
});
