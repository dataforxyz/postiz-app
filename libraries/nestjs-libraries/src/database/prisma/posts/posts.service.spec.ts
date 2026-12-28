jest.mock('@sentry/nestjs', () => ({
  metrics: {
    count: jest.fn(),
  },
}));

jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: {
    createStorage: jest.fn(() => ({
      uploadFile: jest.fn(),
    })),
  },
}));

jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));

jest.mock('@gitroom/helpers/utils/sanitize.post.content', () => ({
  sanitizePostContent: (value: unknown) => value,
}));

import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PostsService } from './posts.service';

describe('PostsService', () => {
  const postRepository = {
    getPostById: jest.fn(),
    changeState: jest.fn(),
    changeDate: jest.fn(),
    createOrUpdatePost: jest.fn(),
  };
  const integrationManager = {
    getSocialIntegration: jest.fn(),
  };
  const integrationService = {};
  const mediaService = {};
  const shortLinkService = {};
  const openaiService = {};
  const rawWorkflowList = jest.fn();
  const rawWorkflowStart = jest.fn();
  const getWorkflowHandle = jest.fn();
  const temporalService = {
    client: {
      getRawClient: jest.fn(() => ({
        workflow: {
          list: rawWorkflowList,
          start: rawWorkflowStart,
        },
      })),
      getWorkflowHandle,
    },
  };
  const refreshIntegrationService = {};

  let service: PostsService;

  beforeEach(() => {
    jest.clearAllMocks();
    rawWorkflowList.mockReturnValue((async function* () {})());
    rawWorkflowStart.mockResolvedValue(undefined);
    temporalService.client.getRawClient.mockReturnValue({
      workflow: {
        list: rawWorkflowList,
        start: rawWorkflowStart,
      },
    });
    service = new PostsService(
      postRepository as any,
      integrationManager as any,
      integrationService as any,
      mediaService as any,
      shortLinkService as any,
      openaiService as any,
      temporalService as any,
      refreshIntegrationService as any
    );
  });

  it('changes status for posts inside the allowed integration scope', async () => {
    jest.spyOn(service, 'startWorkflow').mockResolvedValue(undefined as any);
    postRepository.getPostById.mockResolvedValue({
      id: 'post-1',
      integrationId: 'integration-1',
      integration: {
        providerIdentifier: 'x',
      },
    });

    await expect(
      service.changePostStatus('org-1', 'post-1', 'schedule', [
        'integration-1',
      ])
    ).resolves.toEqual({ id: 'post-1', state: 'QUEUE' });

    expect(postRepository.changeState).toHaveBeenCalledWith('post-1', 'QUEUE');
  });

  it('rejects status changes outside the allowed integration scope', async () => {
    jest.spyOn(service, 'startWorkflow').mockResolvedValue(undefined as any);
    postRepository.getPostById.mockResolvedValue({
      id: 'post-1',
      integrationId: 'integration-2',
      integration: {
        providerIdentifier: 'x',
      },
    });

    await expect(
      service.changePostStatus('org-1', 'post-1', 'schedule', [
        'integration-1',
      ])
    ).rejects.toThrow(BadRequestException);

    expect(postRepository.changeState).not.toHaveBeenCalled();
  });

  it('logs and throws ServiceUnavailableException when Temporal workflow.start fails', async () => {
    const loggerError = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    rawWorkflowStart.mockRejectedValueOnce(new Error('temporal unavailable'));

    await expect(
      service.startWorkflow('tiktok', 'post-42', 'org-1', 'QUEUE')
    ).rejects.toThrow(ServiceUnavailableException);

    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining('post-42'),
      expect.anything()
    );
  });

  it('throws ServiceUnavailableException when Temporal raw client is missing for non-DRAFT posts', async () => {
    const loggerError = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    temporalService.client.getRawClient.mockReturnValue(undefined as any);

    await expect(
      service.startWorkflow('tiktok', 'post-43', 'org-1', 'QUEUE')
    ).rejects.toThrow(ServiceUnavailableException);

    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining('post-43')
    );
  });

  it('does not start a workflow for DRAFT posts', async () => {
    await expect(
      service.startWorkflow('tiktok', 'post-44', 'org-1', 'DRAFT')
    ).resolves.toBeUndefined();

    expect(rawWorkflowStart).not.toHaveBeenCalled();
  });

  it('propagates startWorkflow errors from createPost and marks orphaned QUEUE post ERROR', async () => {
    jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    integrationManager.getSocialIntegration.mockReturnValue({});
    postRepository.createOrUpdatePost.mockResolvedValue({
      posts: [{ id: 'post-99', state: 'QUEUE' }],
    });
    rawWorkflowStart.mockRejectedValueOnce(new Error('temporal down'));

    await expect(
      service.createPost('org-1', {
        type: 'schedule',
        date: '2026-12-29T12:00:00Z',
        shortLink: false,
        tags: [],
        posts: [
          {
            integration: { id: 'int-1' },
            settings: { __type: 'tiktok' },
            value: [{ content: 'hello', image: [] }],
          },
        ],
      } as any)
    ).rejects.toThrow(ServiceUnavailableException);

    expect(postRepository.changeState).toHaveBeenCalledWith(
      'post-99',
      'ERROR',
      expect.stringContaining('temporal down')
    );
  });

  it('propagates startWorkflow errors from changePostStatus and changeDate and reverts prior state', async () => {
    jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    postRepository.getPostById
      .mockResolvedValueOnce({
        id: 'post-1',
        state: 'DRAFT',
        integrationId: 'integration-1',
        integration: { providerIdentifier: 'tiktok' },
      })
      .mockResolvedValueOnce({
        id: 'post-1',
        state: 'ERROR',
        integrationId: 'integration-1',
        integration: { providerIdentifier: 'tiktok' },
      });
    postRepository.changeDate.mockResolvedValue({ id: 'post-1' });
    rawWorkflowStart.mockRejectedValue(new Error('temporal down'));

    await expect(
      service.changePostStatus('org-1', 'post-1', 'schedule')
    ).rejects.toThrow(ServiceUnavailableException);
    expect(postRepository.changeState).toHaveBeenNthCalledWith(
      1,
      'post-1',
      'QUEUE'
    );
    expect(postRepository.changeState).toHaveBeenNthCalledWith(
      2,
      'post-1',
      'DRAFT'
    );

    await expect(
      service.changeDate('org-1', 'post-1', '2026-12-29T12:00:00Z', 'schedule')
    ).rejects.toThrow(ServiceUnavailableException);
    expect(postRepository.changeState).toHaveBeenNthCalledWith(
      3,
      'post-1',
      'ERROR'
    );
  });
});

import { PostsRepository } from './posts.repository';

describe('PostsRepository error diagnostics and guarded release updates', () => {
  it('stores Error.message instead of "{}" in recordPostError', async () => {
    const postModel = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'post-1',
        organizationId: 'org-1',
        integration: { providerIdentifier: 'telegram' },
      }),
      updateMany: jest.fn(),
    };
    const errorsModel = {
      create: jest.fn().mockResolvedValue({ id: 'err-1' }),
    };
    const repo = new PostsRepository(
      { model: { post: postModel } } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { model: { errors: errorsModel } } as any
    );

    await repo.recordPostError('post-1', new Error('transient 502'), [
      { id: 'post-1' },
    ]);

    expect(errorsModel.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        postId: 'post-1',
        organizationId: 'org-1',
        platform: 'telegram',
        message: 'transient 502',
      }),
    });
  });

  it('only updates releaseId/releaseURL in updatePublishedReleaseIfMatching when row matches', async () => {
    const postModel = {
      updateMany: jest
        .fn()
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 }),
    };
    const repo = new PostsRepository(
      { model: { post: postModel } } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      repo.updatePublishedReleaseIfMatching(
        'post-1',
        'v_pub_file~v2-1.123',
        '7482910384756192519',
        'https://www.tiktok.com/@creator/video/7482910384756192519'
      )
    ).resolves.toBe(true);
    expect(postModel.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'post-1',
        releaseId: 'v_pub_file~v2-1.123',
        state: 'PUBLISHED',
        deletedAt: null,
      },
      data: {
        releaseId: '7482910384756192519',
        releaseURL:
          'https://www.tiktok.com/@creator/video/7482910384756192519',
      },
    });

    await expect(
      repo.updatePublishedReleaseIfMatching(
        'post-1',
        'v_pub_file~v2-1.123',
        '7482910384756192519',
        'https://www.tiktok.com/@creator/video/7482910384756192519'
      )
    ).resolves.toBe(false);
  });
});
