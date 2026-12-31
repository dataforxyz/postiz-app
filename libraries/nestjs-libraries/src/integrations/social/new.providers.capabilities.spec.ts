import 'reflect-metadata';
import { validate } from 'class-validator';
import { TumblrDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/tumblr.dto';
import { TumblrProvider } from './tumblr.provider';
import { TiktokBusinessProvider } from './tiktok.business.provider';

class TestableTiktokBusinessProvider extends TiktokBusinessProvider {
  protected override async getImageDimensions() {
    return { width: 1080, height: 1080 };
  }
}

describe('new provider capabilities', () => {
  it('keeps Tumblr image preflight limits aligned with publishing validation', async () => {
    const provider = new TumblrProvider();
    const capabilities = provider.capabilities();
    const images = Array.from({ length: capabilities.maxImages! }, () => ({
      path: 'https://media.example.test/image.png',
    }));

    expect(capabilities.identifier).toBe(provider.identifier);
    expect(capabilities.textMaxChars).toBe(provider.maxLength());
    await expect(provider.checkValidity([images])).resolves.toBe(true);
    await expect(
      provider.checkValidity([[...images, images[0]]])
    ).resolves.not.toBe(true);
  });

  it('reports the Tumblr title limit enforced by the settings DTO', async () => {
    const capabilities = new TumblrProvider().capabilities();
    const settings = new TumblrDto();
    settings.title = 'a'.repeat(capabilities.titleMaxChars!);
    expect(await validate(settings)).toEqual([]);
    settings.title += 'a';
    const errors = await validate(settings);
    expect(
      errors.some(
        (error) => error.property === 'title' && error.constraints?.maxLength
      )
    ).toBe(true);
  });

  it('reports TikTok Business image limits and rejects text-only publishing', async () => {
    const provider = new TestableTiktokBusinessProvider();
    const capabilities = provider.capabilities();
    const images = Array.from({ length: capabilities.maxImages! }, () => ({
      path: 'https://media.example.test/image.png',
    }));

    expect(capabilities.identifier).toBe(provider.identifier);
    expect(capabilities.textMaxChars).toBe(provider.maxLength());
    expect(capabilities.mediaKinds).not.toContain('text');
    await expect(provider.checkValidity([images])).resolves.toBe(true);
    await expect(
      provider.checkValidity([[...images, images[0]]])
    ).resolves.not.toBe(true);
    await expect(provider.checkValidity([[]])).resolves.not.toBe(true);
  });
});
