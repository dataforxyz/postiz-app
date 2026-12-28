const mockActivities = {
  getPostsList: jest.fn(),
  getPost: jest.fn(),
  inAppNotification: jest.fn(),
  changeState: jest.fn(),
  recordPostError: jest.fn(),
  updatePost: jest.fn(),
  sendWebhooks: jest.fn(),
  isCommentable: jest.fn(),
  postSocial: jest.fn(),
  postComment: jest.fn(),
  resolveTikTokPostId: jest.fn(),
  getIntegrationById: jest.fn(),
  refreshTokenWithCause: jest.fn(),
  internalPlugs: jest.fn(),
  globalPlugs: jest.fn(),
  processInternalPlug: jest.fn(),
  processPlug: jest.fn(),
};

const mockSleep = jest.fn().mockResolvedValue(undefined);
const mockPatched = jest.fn().mockReturnValue(true);
const mockStartChild = jest.fn().mockResolvedValue(undefined);
const mockSetHandler = jest.fn();
const mockLogWarn = jest.fn();

class MockApplicationFailure extends Error {
  constructor(
    message: string,
    public type: string
  ) {
    super(message);
  }
}

class MockActivityFailure extends Error {
  constructor(
    message: string,
    public cause?: unknown
  ) {
    super(message);
  }
}

jest.mock('@temporalio/workflow', () => ({
  ActivityFailure: MockActivityFailure,
  ApplicationFailure: MockApplicationFailure,
  proxyActivities: jest.fn(() => mockActivities),
  sleep: (...args: any[]) => mockSleep(...args),
  patched: (...args: any[]) => mockPatched(...args),
  startChild: (...args: any[]) => mockStartChild(...args),
  defineSignal: jest.fn((name: string) => name),
  setHandler: (...args: any[]) => mockSetHandler(...args),
  log: {
    warn: (...args: any[]) => mockLogWarn(...args),
  },
}));

import { postWorkflowV105 } from './post.workflow.v1.0.5';

function makePost(overrides: Record<string, any> = {}) {
  return {
    id: 'post-1',
    organizationId: 'org-1',
    state: 'QUEUE',
    publishDate: new Date(Date.now() - 1000).toISOString(),
    settings: '{}',
    image: JSON.stringify([{ path: 'https://cdn.example/video.mp4' }]),
    intervalInDays: null,
    integration: {
      id: 'int-1',
      organizationId: 'org-1',
      providerIdentifier: 'telegram',
      name: 'Main Channel',
      profile: 'mainhandle',
      token: 'tok-1',
      refreshNeeded: false,
      disabled: false,
    },
    ...overrides,
  };
}

describe('postWorkflowV105', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSleep.mockResolvedValue(undefined);
    mockPatched.mockReturnValue(true);
    mockActivities.internalPlugs.mockResolvedValue([]);
    mockActivities.globalPlugs.mockResolvedValue([]);
    mockActivities.isCommentable.mockResolvedValue(false);
    mockActivities.inAppNotification.mockResolvedValue(undefined);
    mockActivities.changeState.mockResolvedValue(undefined);
    mockActivities.recordPostError.mockResolvedValue(undefined);
    mockActivities.updatePost.mockResolvedValue(undefined);
    mockActivities.sendWebhooks.mockResolvedValue(undefined);
  });

  it('does not mark ERROR on intermediate failures when a later retry succeeds', async () => {
    const post = makePost();
    mockActivities.getPost.mockResolvedValue(post);
    mockActivities.getPostsList.mockResolvedValue([post]);
    mockActivities.postSocial
      .mockRejectedValueOnce(new Error('transient 502 #1'))
      .mockRejectedValueOnce(new Error('transient 502 #2'))
      .mockResolvedValueOnce([
        {
          id: 'post-1',
          postId: 'tg-123',
          releaseURL: 'https://t.me/channel/123',
          status: 'success',
        },
      ]);

    await postWorkflowV105({
      taskQueue: 'telegram',
      postId: 'post-1',
      organizationId: 'org-1',
    });

    expect(mockActivities.postSocial).toHaveBeenCalledTimes(3);
    expect(mockActivities.changeState).not.toHaveBeenCalled();
    expect(mockActivities.recordPostError).toHaveBeenCalledTimes(2);
    expect(mockLogWarn).toHaveBeenCalledTimes(2);
    expect(mockActivities.updatePost).toHaveBeenCalledWith(
      'post-1',
      'tg-123',
      'https://t.me/channel/123'
    );
  });

  it('marks ERROR only on the final attempt when all 5 retries fail', async () => {
    const post = makePost();
    mockActivities.getPost.mockResolvedValue(post);
    mockActivities.getPostsList.mockResolvedValue([post]);
    const err = new Error('persistent failure');
    mockActivities.postSocial.mockRejectedValue(err);

    const result = await postWorkflowV105({
      taskQueue: 'telegram',
      postId: 'post-1',
      organizationId: 'org-1',
    });

    expect(result).toBe(false);
    expect(mockActivities.postSocial).toHaveBeenCalledTimes(5);
    expect(mockActivities.recordPostError).toHaveBeenCalledTimes(4);
    expect(mockActivities.changeState).toHaveBeenCalledTimes(1);
    expect(mockActivities.changeState).toHaveBeenCalledWith(
      'post-1',
      'ERROR',
      err,
      [post]
    );
  });

  it('marks ERROR immediately without retrying on bad_body', async () => {
    const post = makePost();
    mockActivities.getPost.mockResolvedValue(post);
    mockActivities.getPostsList.mockResolvedValue([post]);
    const badBody = new MockActivityFailure(
      'activity failed',
      new MockApplicationFailure('invalid media', 'bad_body')
    );
    mockActivities.postSocial.mockRejectedValue(badBody);

    const result = await postWorkflowV105({
      taskQueue: 'telegram',
      postId: 'post-1',
      organizationId: 'org-1',
    });

    expect(result).toBe(false);
    expect(mockActivities.postSocial).toHaveBeenCalledTimes(1);
    expect(mockActivities.recordPostError).not.toHaveBeenCalled();
    expect(mockActivities.changeState).toHaveBeenCalledTimes(1);
    expect(mockActivities.changeState).toHaveBeenCalledWith(
      'post-1',
      'ERROR',
      badBody,
      [post]
    );
  });

  it('marks ERROR if refresh_token repeats through the final attempt', async () => {
    const post = makePost();
    mockActivities.getPost.mockResolvedValue(post);
    mockActivities.getPostsList.mockResolvedValue([post]);
    const refreshErr = new MockActivityFailure(
      'activity failed',
      new MockApplicationFailure('expired token', 'refresh_token')
    );
    mockActivities.postSocial.mockRejectedValue(refreshErr);
    mockActivities.refreshTokenWithCause.mockResolvedValue({
      accessToken: 'refreshed-token',
    });

    const result = await postWorkflowV105({
      taskQueue: 'telegram',
      postId: 'post-1',
      organizationId: 'org-1',
    });

    expect(result).toBe(false);
    expect(mockActivities.postSocial).toHaveBeenCalledTimes(5);
    expect(mockActivities.changeState).toHaveBeenCalledTimes(1);
    expect(mockActivities.changeState).toHaveBeenCalledWith(
      'post-1',
      'ERROR',
      refreshErr,
      [post]
    );
  });

  it('runs bounded TikTok video ID follow-up when published with profile URL only', async () => {
    const post = makePost({
      integration: {
        id: 'int-tt',
        organizationId: 'org-1',
        providerIdentifier: 'tiktok',
        name: 'TikTok Acct',
        profile: 'creatorhandle',
        token: 'tok-1',
        refreshNeeded: false,
        disabled: false,
      },
    });
    mockActivities.getPost.mockResolvedValue(post);
    mockActivities.getPostsList.mockResolvedValue([post]);
    mockActivities.postSocial.mockResolvedValue([
      {
        id: 'post-1',
        postId: 'v_pub_file~v2-1.7482910384756192519',
        releaseURL: 'https://www.tiktok.com/@creatorhandle',
        status: 'success',
      },
    ]);
    mockActivities.resolveTikTokPostId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: '7482910384756192519',
        url: 'https://www.tiktok.com/@creatorhandle/video/7482910384756192519',
      });

    await postWorkflowV105({
      taskQueue: 'tiktok',
      postId: 'post-1',
      organizationId: 'org-1',
    });

    expect(mockActivities.resolveTikTokPostId).toHaveBeenCalledTimes(2);
    expect(mockActivities.resolveTikTokPostId).toHaveBeenCalledWith(
      post.integration,
      'post-1',
      'v_pub_file~v2-1.7482910384756192519',
      false
    );
    expect(mockActivities.changeState).not.toHaveBeenCalled();
  });

  it('skips TikTok follow-up when postSocial already returned a numeric video ID', async () => {
    const post = makePost({
      integration: {
        id: 'int-tt',
        organizationId: 'org-1',
        providerIdentifier: 'tiktok',
        name: 'TikTok Acct',
        profile: 'creatorhandle',
        token: 'tok-1',
        refreshNeeded: false,
        disabled: false,
      },
    });
    mockActivities.getPost.mockResolvedValue(post);
    mockActivities.getPostsList.mockResolvedValue([post]);
    mockActivities.postSocial.mockResolvedValue([
      {
        id: 'post-1',
        postId: '7482910384756192519',
        releaseURL:
          'https://www.tiktok.com/@creatorhandle/video/7482910384756192519',
        status: 'success',
      },
    ]);

    await postWorkflowV105({
      taskQueue: 'tiktok',
      postId: 'post-1',
      organizationId: 'org-1',
    });

    expect(mockActivities.resolveTikTokPostId).not.toHaveBeenCalled();
  });

  it('stops TikTok follow-up gracefully after bounded attempts without marking ERROR', async () => {
    const post = makePost({
      integration: {
        id: 'int-tt',
        organizationId: 'org-1',
        providerIdentifier: 'tiktok',
        name: 'TikTok Acct',
        profile: 'creatorhandle',
        token: 'tok-1',
        refreshNeeded: false,
        disabled: false,
      },
    });
    mockActivities.getPost.mockResolvedValue(post);
    mockActivities.getPostsList.mockResolvedValue([post]);
    mockActivities.postSocial.mockResolvedValue([
      {
        id: 'post-1',
        postId: 'v_pub_file~v2-1.pending',
        releaseURL: 'https://www.tiktok.com/@creatorhandle',
        status: 'success',
      },
    ]);
    mockActivities.resolveTikTokPostId.mockResolvedValue(null);

    await postWorkflowV105({
      taskQueue: 'tiktok',
      postId: 'post-1',
      organizationId: 'org-1',
    });

    expect(mockActivities.resolveTikTokPostId).toHaveBeenCalledTimes(4);
    expect(mockActivities.changeState).not.toHaveBeenCalled();
  });
});
