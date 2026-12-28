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

  it('propagates startWorkflow errors from createPost instead of swallowing them', async () => {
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
  });

  it('propagates startWorkflow errors from changePostStatus and changeDate', async () => {
    jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    postRepository.getPostById.mockResolvedValue({
      id: 'post-1',
      state: 'QUEUE',
      integrationId: 'integration-1',
      integration: { providerIdentifier: 'tiktok' },
    });
    postRepository.changeDate.mockResolvedValue({ id: 'post-1' });
    rawWorkflowStart.mockRejectedValue(new Error('temporal down'));

    await expect(
      service.changePostStatus('org-1', 'post-1', 'schedule')
    ).rejects.toThrow(ServiceUnavailableException);

    await expect(
      service.changeDate('org-1', 'post-1', '2026-12-29T12:00:00Z', 'schedule')
    ).rejects.toThrow(ServiceUnavailableException);
  });
});
