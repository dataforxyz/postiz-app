import 'reflect-metadata';
import { isSeedanceEnabled } from './seedance/seedance';
import { VideoManager } from './video.manager';

describe('video provider compatibility and opt-in policy', () => {
  it('requires explicit opt-in and credentials for the new Seedance provider', () => {
    expect(
      isSeedanceEnabled({ NODE_ENV: 'test', EVOLINK_API_KEY: 'configured' })
    ).toBe(false);
    expect(
      isSeedanceEnabled({ NODE_ENV: 'test', ENABLE_SEEDANCE: 'true' })
    ).toBe(false);
    expect(
      isSeedanceEnabled({
        NODE_ENV: 'test',
        ENABLE_SEEDANCE: 'true',
        EVOLINK_API_KEY: 'configured',
      })
    ).toBe(true);
  });

  it('does not resolve a provider whose availability flag is false', () => {
    const getMetadata = jest
      .spyOn(Reflect, 'getMetadata')
      .mockReturnValue([
        { identifier: 'seedance', available: false, target: class Seedance {} },
      ]);
    const videoManager = new VideoManager({ get: jest.fn() } as any);

    expect(videoManager.getVideoByName('seedance')).toBeUndefined();

    getMetadata.mockRestore();
  });
});
