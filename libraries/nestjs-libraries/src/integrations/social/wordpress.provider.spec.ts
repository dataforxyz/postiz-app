import 'reflect-metadata';
import type { Integration } from '@prisma/client';
import { WordpressProvider } from './wordpress.provider';

describe('WordPress cover uploads', () => {
  const domain = 'https://blog.example';
  const token = Buffer.from(
    JSON.stringify({ domain, username: 'user', password: 'example' })
  ).toString('base64');
  const cover = { id: 'cover', path: 'https://media.example/cover.jpg' };
  const post = {
    id: 'local',
    message: 'Content',
    settings: { type: 'posts', title: 'Article', main_image: cover },
  };
  const submit = (provider: WordpressProvider) =>
    provider.post('channel', token, [post], {} as Integration);

  let provider: WordpressProvider;
  beforeEach(() => {
    provider = new WordpressProvider();
    jest
      .spyOn(provider as any, 'safeWordpressDomain')
      .mockResolvedValue(domain);
    jest.spyOn(provider, 'postTypes').mockResolvedValue([{ id: 'posts' }]);
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('unexpected request'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses the detected image bytes for both filename and MIME type', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2pIBsAAAAASUVORK5CYII=',
      'base64'
    );
    const request = jest
      .spyOn(provider, 'fetch')
      .mockResolvedValueOnce(
        new Response(png, { headers: { 'Content-Type': 'image/jpeg' } })
      )
      .mockResolvedValueOnce(Response.json({ id: 42 }))
      .mockResolvedValueOnce(
        Response.json({ id: 1, link: domain + '/article' })
      );
    await submit(provider);
    expect(request.mock.calls[0][0]).toBe(cover.path);
    expect(request.mock.calls[1][0]).toBe(domain + '/wp-json/wp/v2/media');
    expect(request.mock.calls[1][1]?.headers).toMatchObject({
      'Content-Disposition': expect.stringMatching(
        /^attachment; filename="[a-zA-Z0-9]{10}\.png"$/
      ),
      'Content-Type': 'image/png',
    });
    expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toMatchObject({
      featured_media: 42,
    });
  });

  it('stops before an authenticated upload for unsupported cover bytes', async () => {
    const request = jest.spyOn(provider, 'fetch').mockResolvedValueOnce(
      new Response('non-image content', {
        headers: { 'Content-Type': 'image/jpeg' },
      })
    );
    await expect(submit(provider)).rejects.toMatchObject({ type: 'bad_body' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe(cover.path);
  });
});
