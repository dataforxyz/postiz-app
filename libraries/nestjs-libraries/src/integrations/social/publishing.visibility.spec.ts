import 'reflect-metadata';
import type { Integration } from '@prisma/client';
import { LinkedinProvider } from './linkedin.provider';
import { LinkedinPageProvider } from './linkedin.page.provider';
import { MastodonProvider } from './mastodon.provider';

const integration = { internalId: 'user' } as Integration;

beforeEach(() => {
  jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('Unexpected request'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each([
  { Provider: LinkedinProvider, author: 'person', visibility: 'CONNECTIONS' },
  {
    Provider: LinkedinPageProvider,
    author: 'organization',
    visibility: 'PUBLIC',
  },
])('LinkedIn $author pending posts', ({ Provider, author, visibility }) => {
  it('retains the correct audience through the create confirmation step', async () => {
    const provider = new Provider();
    const request = jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(null, {
          status: 201,
          headers: { 'x-restli-id': 'urn:li:share:1' },
        })
      );

    const [post] = await provider.postPending(
      'user',
      'token',
      [
        {
          id: 'post',
          message: 'Update',
          settings: {
            visibility: 'CONNECTIONS',
            post_as_images_carousel: false,
          },
        },
      ],
      integration
    );
    const first = await provider.checkPostStatus(
      'token',
      JSON.parse(JSON.stringify(post.pendingData)),
      integration
    );
    if (first.status !== 'ready') throw new Error('Expected ready to create');
    const armed = await provider.finalizePost(
      'token',
      first.pendingData,
      integration
    );
    if (armed.status !== 'pending')
      throw new Error('Missing create confirmation');
    const confirmed = await provider.checkPostStatus(
      'token',
      armed.pendingData,
      integration
    );
    if (confirmed.status !== 'ready')
      throw new Error('Expected create confirmation');
    expect(request).not.toHaveBeenCalled();
    await expect(
      provider.finalizePost('token', confirmed.pendingData, integration)
    ).resolves.toMatchObject({ status: 'completed', postId: 'urn:li:share:1' });
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({
      author: 'urn:li:' + author + ':user',
      visibility,
    });

    // Replaying a confirmed create with an unknown outcome must never post twice.
    await expect(
      provider.checkPostStatus('token', confirmed.pendingData, integration)
    ).rejects.toThrow(/already published/);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

it('retains private Mastodon visibility on the initial status and reply', async () => {
  const provider = new MastodonProvider();
  const request = jest
    .spyOn(provider, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 'first' }))
    .mockResolvedValueOnce(Response.json({ id: 'reply' }));
  const posts = [
    {
      id: 'post',
      message: 'Update',
      settings: { visibility: 'private' as const },
    },
  ];
  const [post] = await provider.postPending(
    'user',
    'token',
    posts,
    integration
  );
  const check = await provider.checkPostStatus(
    'token',
    JSON.parse(JSON.stringify(post.pendingData)),
    integration
  );
  if (check.status !== 'ready') throw new Error('Expected ready to create');
  await provider.finalizePost('token', check.pendingData, integration);
  await provider.comment(
    'user',
    'first',
    undefined,
    'token',
    posts,
    integration
  );
  expect(request.mock.calls[0][1]?.headers).toMatchObject({
    'Idempotency-Key': post.pendingData.idempotencyKey,
  });
  const [status, reply] = request.mock.calls.map(
    ([, options]) => options?.body as FormData
  );
  expect(status.get('visibility')).toBe('private');
  expect(reply.get('visibility')).toBe('private');
  expect(reply.get('in_reply_to_id')).toBe('first');
});
