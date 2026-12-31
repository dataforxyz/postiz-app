import 'reflect-metadata';
import type { Integration } from '@prisma/client';
import type { AxiosInstance } from 'axios';
import { Readable } from 'stream';
import { TikTokDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/tiktok.dto';
import { TiktokBusinessProvider } from './tiktok.business.provider';
import { TumblrProvider } from './tumblr.provider';

jest.mock('@gitroom/helpers/utils/timer', () => ({ timer: jest.fn() }));

const channel = { internalId: 'creator' } as Integration;
const video = {
  type: 'video' as const,
  path: 'https://media.example/clip.mp4',
};
const photo = {
  type: 'image' as const,
  path: 'https://media.example/picture.jpg',
};

function unconfirmed(identifier: string, reason: string) {
  return {
    type: 'bad_body',
    nonRetryable: true,
    message: expect.stringContaining(reason),
    details: [{ identifier, unconfirmed: true }],
  };
}

beforeEach(() => {
  jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('unexpected request'));
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('TikTok Business publication', () => {
  const provider = new TiktokBusinessProvider();
  const submit = (
    media: typeof video | typeof photo = video,
    settings = new TikTokDto()
  ) =>
    provider.postPending(
      'creator',
      'token',
      [{ id: 'post', message: 'hello', settings, media: [media] }],
      channel
    );

  it.each([video, photo])(
    'does not replay an HTTP 500 on a $type publish',
    async (media) => {
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(
          new Response('gateway failure', { status: 500 })
        );
      await expect(submit(media)).rejects.toMatchObject(
        unconfirmed('tiktok-business', 'HTTP 500')
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/publish/'),
        expect.objectContaining({ method: 'POST' })
      );
    }
  );

  it('treats a lost publish response as uncertain', async () => {
    jest.mocked(fetch).mockRejectedValueOnce(
      Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNRESET' },
      })
    );
    await expect(submit()).rejects.toMatchObject(
      unconfirmed('tiktok-business', 'ECONNRESET')
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['invalid response', 'not JSON'],
    ['missing publish ID', '{"code":0,"data":{}}'],
  ])('stops after a successful response with %s', async (reason, body) => {
    jest.mocked(fetch).mockResolvedValueOnce(new Response(body));
    await expect(submit()).rejects.toMatchObject(
      unconfirmed('tiktok-business', reason)
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves a connection failure before submission retryable', async () => {
    const error = Object.assign(new Error('DNS lookup failed'), {
      cause: { code: 'EAI_AGAIN' },
    });
    jest.mocked(fetch).mockRejectedValueOnce(error);
    await expect(submit()).rejects.toBe(error);
  });

  it('does not classify a failure while preparing a photo as a submitted post', async () => {
    const error = new Error('lookup failed');
    jest.spyOn(provider, 'musicSearch').mockRejectedValueOnce(error);
    await expect(
      submit(photo, { ...new TikTokDto(), autoAddMusic: 'yes' })
    ).rejects.toBe(error);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['Access token has expired', 'refresh_token'],
    ['invalid_params', 'bad_body'],
  ])('retains the explicit API error for %s', async (message, type) => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ code: 40000, message }));
    await expect(submit()).rejects.toMatchObject({
      type,
      details: [expect.not.objectContaining({ unconfirmed: true })],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a rate limit and returns the accepted share for polling', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(
        Response.json({ code: 0, data: { share_id: 'share' } })
      );
    await expect(submit()).resolves.toMatchObject([
      { status: 'pending', pendingData: { publishId: 'share' } },
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('still treats a gateway failure on the last allowed attempt as unconfirmed', async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(new Response(null, { status: 429 }));
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 504 }));
    await expect(submit()).rejects.toMatchObject(
      unconfirmed('tiktok-business', 'HTTP 504')
    );
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps an HTTP authentication rejection refreshable', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(submit()).rejects.toMatchObject({ type: 'refresh_token' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a server error on the read-only status check retryable', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(new Response('gateway failure', { status: 500 }))
      .mockResolvedValueOnce(
        Response.json({ code: 0, data: { status: 'PUBLISH_COMPLETE' } })
      );
    await expect(
      provider.checkPostStatus('token', { publishId: 'share' }, channel)
    ).resolves.toMatchObject({ status: 'completed' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      jest
        .mocked(fetch)
        .mock.calls.every(([, options]) => options?.method === 'GET')
    ).toBe(true);
  });
});

class TestTumblrProvider extends TumblrProvider {
  readonly send = jest.fn();
  protected override getSsrfSafeAxios() {
    return { post: this.send } as unknown as AxiosInstance;
  }

  override mediaSize = jest.fn().mockResolvedValue(5);
  override mediaStream = jest.fn(async () => Readable.from(['video']));
}

describe('Tumblr creation', () => {
  let provider: TestTumblrProvider;
  beforeEach(() => {
    provider = new TestTumblrProvider();
  });

  const submit = (withVideo = false) =>
    provider.postPending(
      'creator',
      'token',
      [
        {
          id: 'post',
          message: 'hello',
          settings: {},
          media: withVideo ? [video] : [],
        },
      ],
      channel
    );

  it.each([true, false])(
    'does not retry an interrupted POST (video %p)',
    async (withVideo) => {
      provider.send.mockRejectedValueOnce(
        Object.assign(new Error('interrupted'), { code: 'ECONNRESET' })
      );
      await expect(submit(withVideo)).rejects.toMatchObject(
        unconfirmed('tumblr', 'ECONNRESET')
      );
      expect(provider.send).toHaveBeenCalledTimes(1);
    }
  );

  it.each([408, 500, 502, 503, 504])(
    'does not repeat a create after HTTP %i',
    async (status) => {
      provider.send.mockRejectedValueOnce({
        response: { status, data: 'gateway failure' },
      });
      await expect(submit(true)).rejects.toMatchObject(
        unconfirmed('tumblr', 'HTTP ' + status)
      );
      expect(provider.send).toHaveBeenCalledTimes(1);
      expect(provider.mediaStream).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['malformed', { response: {} }])(
    'does not mark a missing post ID as published (%j)',
    async (data) => {
      provider.send.mockResolvedValueOnce({ data });
      await expect(submit()).rejects.toMatchObject(
        unconfirmed('tumblr', 'missing post ID')
      );
      expect(provider.send).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps a failed media read retryable before attempting the POST', async () => {
    const error = new Error('media unavailable');
    provider.mediaSize.mockRejectedValueOnce(error);
    await expect(submit(true)).rejects.toBe(error);
    expect(provider.send).not.toHaveBeenCalled();
  });

  it('leaves an initial connection refusal retryable', async () => {
    const error = Object.assign(new Error('connection refused'), {
      code: 'ECONNREFUSED',
    });
    provider.send.mockRejectedValueOnce(error);
    await expect(submit()).rejects.toBe(error);
  });

  it.each([
    [401, 'refresh_token'],
    [400, 'bad_body'],
  ] as const)('retains explicit HTTP %i rejections', async (status, type) => {
    provider.send.mockRejectedValueOnce({
      response: { status, data: { code: 8001 } },
    });
    await expect(submit()).rejects.toMatchObject({
      type,
      details: [expect.not.objectContaining({ unconfirmed: true })],
    });
    expect(provider.send).toHaveBeenCalledTimes(1);
  });

  it('can repeat a rate-limited JSON create with the original body', async () => {
    provider.send
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockResolvedValueOnce({ data: { response: { id_string: '123' } } });
    await expect(submit()).resolves.toMatchObject([
      {
        status: 'completed',
        postId: '123',
        releaseURL: 'https://www.tumblr.com/creator/123',
      },
    ]);
    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(provider.send).toHaveBeenLastCalledWith(
      'https://api.tumblr.com/v2/blog/creator/posts',
      { content: [{ type: 'text', text: 'hello' }], state: 'published' },
      expect.objectContaining({
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
        }),
      })
    );
  });

  it('rebuilds the video stream only after a known upload rejection', async () => {
    provider.send
      .mockRejectedValueOnce({
        response: { status: 400, data: { code: 8009 } },
      })
      .mockResolvedValueOnce({ data: { response: { post_id: '123' } } });
    await expect(submit(true)).resolves.toMatchObject([
      { status: 'pending', pendingData: { postId: '123' } },
    ]);
    expect(provider.mediaStream).toHaveBeenCalledTimes(2);
    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(provider.send.mock.calls[0][1]).not.toBe(
      provider.send.mock.calls[1][1]
    );
  });
});
