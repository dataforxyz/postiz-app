const mockRemove = jest.fn();
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: {
    createStorage: () => ({
      isStoredUrl: (url: string) => url.startsWith('https://storage.example/'),
      removeFile: mockRemove,
      publicUrl: (key: string) => 'https://storage.example/' + key,
      writeFile: jest.fn(),
    }),
    createProcessor: () => null,
    createIngestProcessor: () => null,
    createClipProcessor: () => null,
  },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));
jest.mock('@gitroom/nestjs-libraries/openai/openai.service', () => ({
  OpenaiService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/videos/video.manager', () => ({
  VideoManager: class {},
}));
jest.mock('../subscriptions/subscription.service', () => ({
  SubscriptionService: class {},
}));
jest.mock('../organizations/organization.service', () => ({
  OrganizationService: class {},
}));
jest.mock('../integrations/integration.service', () => ({
  IntegrationService: class {},
}));
jest.mock('../posts/posts.service', () => ({ PostsService: class {} }));

import { MediaService } from './media.service';
import { MediaRepository } from './media.repository';
import { ClippingService } from '../clipping/clipping.service';
import { OrganizationDeletionRepository } from '../organizations/organization.deletion.repository';

function fixture() {
  const media = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const post = { findMany: jest.fn().mockResolvedValue([]) };
  const integration = { findMany: jest.fn().mockResolvedValue([]) };
  const db = { model: { media, post, integration } } as any;
  const repository = new MediaRepository(db, db, db);
  const service = new MediaService(
    repository,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
  const deletion = new OrganizationDeletionRepository(
    ...(Array(OrganizationDeletionRepository.length).fill(
      db
    ) as ConstructorParameters<typeof OrganizationDeletionRepository>)
  );
  return { media, post, repository, service, deletion };
}

describe('Deleted workspace media cleanup', () => {
  const bucket = 'https://storage.example/';
  beforeEach(() => {
    mockRemove.mockReset();
  });

  it('keeps a file and thumbnail used only by another team’s post', async () => {
    const { media, post, service } = fixture();
    media.findMany.mockResolvedValueOnce([
      {
        id: 'video',
        path: bucket + 'video_1.mp4',
        thumbnail: bucket + 'preview.jpg',
      },
      { id: 'own', path: bucket + 'own.png', thumbnail: null },
    ]);
    post.findMany.mockResolvedValue([
      {
        id: 'draft',
        image: JSON.stringify([
          { path: bucket + '/video_1.mp4', thumbnail: bucket + 'preview.jpg' },
          {
            path: 'https://different.example/own.png',
            alt: bucket + 'own.png',
          },
        ]).replace(/\//g, '\\/'),
      },
    ]);

    await expect(service.deleteOrganizationMediaPage('old')).resolves.toEqual({
      cursor: 'own',
      failed: 0,
    });
    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith(bucket + 'own.png');
    expect(post.findMany).toHaveBeenCalledTimes(2);
    const [main, thumbnail] = post.findMany.mock.calls.map(([query]) => query);
    expect(main.where).toMatchObject({
      organizationId: { not: 'old' },
      organization: { deletedAt: null },
      deletedAt: null,
      OR: expect.arrayContaining([{ image: { contains: 'video\\_1.mp4"' } }]),
    });
    expect(thumbnail.where.OR).toEqual([
      { image: { contains: 'preview.jpg"' } },
      { settings: { contains: 'preview.jpg"' } },
    ]);
  });

  it('keeps covers and thumbnails used only in another post’s settings', async () => {
    const { post, repository } = fixture();
    const paths = ['cover.png', 'thumb.jpg', 'article.jpg'].map(
      (name) => bucket + name
    );
    post.findMany.mockResolvedValue([
      {
        id: 'queued',
        image: 'invalid',
        settings: JSON.stringify({
          main_image: { path: paths[0] },
          thumbnail: { path: paths[1] },
          article_cover: { path: paths[2] },
          title: bucket + 'private.png',
        }),
      },
    ]);
    await expect(
      repository.getPathsOfOthers('old', [...paths, bucket + 'private.png'])
    ).resolves.toEqual(paths);
    expect(post.findMany.mock.calls[0][0].where.OR).toContainEqual({
      settings: { contains: 'cover.png"' },
    });
  });

  it.each([bucket, 'https://previous.example/'])(
    'preserves clips originally served from %s when cleaning temporary files',
    async (original) => {
      const { service, post } = fixture();
      post.findMany.mockResolvedValue([
        {
          id: 'live',
          image: JSON.stringify([{ path: original + 'clip-used.mp4' }]),
          settings: JSON.stringify({
            thumbnail: { path: original + 'clip-used.jpg' },
          }),
        },
      ]);
      const clipping = new ClippingService(
        {
          getDeletedOrganizationClippings: async () => [
            {
              id: 'job',
              clips: [
                {
                  id: 'used',
                  path: original + 'clip-used.mp4',
                  thumbnail: original + 'clip-used.jpg',
                },
                {
                  id: 'unused',
                  path: original + 'clip-unused.mp4',
                  thumbnail: null,
                },
              ],
            },
          ],
        } as any,
        null,
        null,
        null,
        null,
        service,
        null,
        null,
        null
      );
      await expect(clipping.deleteOrganizationFiles('old')).resolves.toEqual({
        cursor: null,
        failed: 0,
      });
      expect(mockRemove.mock.calls.map(([file]) => file).sort()).toEqual(
        [
          'clipping-job-transcript.json',
          'clipping-job-audio.ogg',
          'clip-used-source.mp4',
          'clip-used-words.json',
          'clip-unused-source.mp4',
          'clip-unused-words.json',
          bucket + 'clip-unused.mp4',
          bucket + 'clip-unused.jpg',
        ].sort()
      );
    }
  );

  it('cleans an unshared generated key skipped by the earlier media pass after a URL change', async () => {
    const { service, media } = fixture();
    const current = bucket + 'clip-unused.mp4';
    const previous = bucket + '/clip-unused.mp4';
    media.findMany.mockResolvedValueOnce([{ path: previous }]);
    jest
      .spyOn((service as any).storage, 'isStoredUrl')
      .mockImplementation((url) => url === current);
    await expect(
      service.removeUnrecordedFiles(
        'old',
        [current],
        new Map([[current, previous]])
      )
    ).resolves.toBe(0);
    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith(current);
  });

  it('checks bounded post pages and batches even after a malformed or unrelated match', async () => {
    const { post, repository } = fixture();
    const files = Array.from({ length: 129 }, (_, i) => bucket + i + '.png');
    post.findMany
      .mockResolvedValueOnce(
        Array.from({ length: 100 }, (_, i) => ({
          id: String(i),
          image: '{invalid',
        }))
      )
      .mockResolvedValueOnce([
        { id: 'next', image: JSON.stringify([{ path: files[0] }]) },
      ])
      .mockResolvedValueOnce([
        { id: 'last', image: JSON.stringify([{ thumbnail: files[128] }]) },
      ]);
    await expect(repository.getPathsOfOthers('old', files)).resolves.toEqual([
      files[0],
      files[128],
    ]);
    expect(post.findMany.mock.calls.map(([q]) => q.where.OR.length)).toEqual([
      256, 256, 2,
    ]);
    expect(post.findMany.mock.calls[1][0]).toMatchObject({
      where: { id: { gt: '99' } },
      orderBy: { id: 'asc' },
      take: 100,
      select: { id: true, image: true, settings: true },
    });
    expect(post.findMany.mock.calls[2][0].where.id).toBeUndefined();
  });

  it('protects retained avatars, including duplicate paths, before pagination and at write time', async () => {
    const { media, repository, deletion } = fixture();
    const avatar = {
      id: 'avatar',
      path: bucket + 'user.jpg',
      thumbnail: bucket + 'mini.jpg',
    };
    const references = {
      OR: expect.arrayContaining([
        { userPicture: { some: { deletedAt: null } } },
        { agencies: { some: { deletedAt: null, user: { deletedAt: null } } } },
        {
          oauthApps: {
            some: {
              deletedAt: null,
              OR: [
                { organizationId: null },
                { organizationId: { not: 'old' } },
              ],
            },
          },
        },
      ]),
    };
    await repository.getDeletedOrganizationMedia('old');
    expect(media.findMany.mock.calls[0][0].where).toMatchObject({
      organizationId: 'old',
      NOT: references,
    });

    media.findMany.mockResolvedValueOnce([avatar]);
    await expect(
      repository.getPathsOfOthers('old', [avatar.path, avatar.thumbnail])
    ).resolves.toEqual([avatar.path, avatar.thumbnail]);
    expect(media.findMany.mock.calls[1][0].where.OR).toContainEqual(references);
    await repository.markMediaDeleted('old', ['copy']);
    expect(media.updateMany.mock.calls[0][0].where).toMatchObject({
      organizationId: 'old',
      NOT: references,
    });

    // A user picked a picture after the first query. Check another page,
    // then finish when only retained rows are left.
    media.findMany
      .mockResolvedValueOnce([{ id: 'new-avatar' }])
      .mockResolvedValueOnce([{ id: 'own' }]);
    media.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(deletion.overwriteMedia('old')).resolves.toBe(1);
    await expect(deletion.overwriteMedia('old')).resolves.toBe(1);
    await expect(deletion.overwriteMedia('old')).resolves.toBe(0);
    for (const [query] of media.findMany.mock.calls.slice(2)) {
      expect(query.where).toMatchObject({
        organizationId: 'old',
        NOT: references,
      });
    }
    expect(media.updateMany).toHaveBeenCalledTimes(3);
    expect(media.updateMany.mock.calls[1][0].where).toMatchObject({
      organizationId: 'old',
      id: { in: ['new-avatar'] },
      NOT: references,
    });
  });

  it('retains another workspace’s files and thumbnails across bucket URL variants', async () => {
    const repository = {
      getDeletedOrganizationMedia: async () => [
        { id: 'own', path: bucket + 'own.mp4', thumbnail: bucket + 'own.jpg' },
        {
          id: 'shared',
          path: bucket + '/shared.png',
          thumbnail: bucket + 'thumbnail.png',
        },
        { id: 'external', path: 'https://external.example/own.mp4' },
      ],
      getPathsOfOthers: jest.fn(async () => [
        bucket + 'shared.png',
        bucket + '/own.jpg',
      ]),
      getOrganizationMediaByPaths: async () => [
        { path: bucket + 'thumbnail.png' },
      ],
      markMediaDeleted: jest.fn(),
    };
    const service = new MediaService(
      repository as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    await expect(
      service.deleteOrganizationMediaPage('deleted')
    ).resolves.toEqual({
      cursor: 'external',
      failed: 0,
    });
    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith(bucket + 'own.mp4');
    expect(repository.getPathsOfOthers).toHaveBeenCalledWith(
      'deleted',
      expect.arrayContaining([bucket + 'shared.png', bucket + '/shared.png'])
    );
  });
});
