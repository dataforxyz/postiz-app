import {
  ActivityFailure,
  ApplicationFailure,
  TimeoutFailure,
} from '@temporalio/common';

const mockActivities = {
  getPost: jest.fn(),
  getPostsList: jest.fn(),
  inAppNotification: jest.fn(),
  changeState: jest.fn(),
  recordPostError: jest.fn(),
  updatePost: jest.fn(),
  setPostNote: jest.fn(),
  sendWebhooks: jest.fn(),
  isCommentable: jest.fn(),
  postSocialPending: jest.fn(),
  postComment: jest.fn(),
  checkPostStatus: jest.fn(),
  finalizePost: jest.fn(),
  getIntegrationById: jest.fn(),
  resolveTikTokPostId: jest.fn(),
  refreshTokenWithCause: jest.fn(),
  internalPlugs: jest.fn(),
  globalPlugs: jest.fn(),
  processPlug: jest.fn(),
};
const mockStartChild = jest.fn();

jest.mock('@temporalio/workflow', () => ({
  ActivityFailure: jest.requireActual('@temporalio/common').ActivityFailure,
  ApplicationFailure:
    jest.requireActual('@temporalio/common').ApplicationFailure,
  proxyActivities: () => mockActivities,
  sleep: jest.fn(),
  log: { warn: jest.fn() },
  startChild: (...args: any[]) => mockStartChild(...args),
  defineSignal: (name: string) => name,
  setHandler: jest.fn(),
}));

import { sleep } from '@temporalio/workflow';
import { postWorkflowV113 } from './post.workflow.v1.1.3';

function activityFailure(cause: Error) {
  return new ActivityFailure(
    'Activity failed',
    'publish',
    '1',
    'MAXIMUM_ATTEMPTS_REACHED',
    'worker',
    cause
  );
}

function timeout(details?: string) {
  return activityFailure(new TimeoutFailure('Timed out', details, 'HEARTBEAT'));
}

const args = { taskQueue: 'example', postId: 'post', organizationId: 'org' };
const result = {
  id: 'post',
  status: 'success',
  postId: 'release',
  releaseURL: 'url',
};
const pending = { id: 'post', status: 'pending', pendingData: { upload: 1 } };
const ready = { status: 'ready', pendingData: { upload: 2 } };
const completed = { ...result, status: 'completed', note: 'provider note' };

function post(overrides = {}) {
  return {
    id: 'post',
    organizationId: 'org',
    state: 'QUEUE',
    publishDate: '2025-05-01T12:00:00Z',
    settings: '{}',
    integration: {
      id: 'channel',
      organizationId: 'org',
      providerIdentifier: 'example',
      name: 'test channel',
      token: 'old',
      refreshToken: 'old-refresh',
    },
    ...overrides,
  };
}

describe('postWorkflowV113', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockActivities.getPost.mockResolvedValue(post());
    mockActivities.getPostsList.mockResolvedValue([post()]);
    mockActivities.postSocialPending.mockResolvedValue([result]);
    mockActivities.internalPlugs.mockResolvedValue([]);
    mockActivities.globalPlugs.mockResolvedValue([]);
  });

  it.each(['PUBLISHED', 'DRAFT', 'ERROR'])(
    'ignores a stale sweep for a %s post',
    async (state) => {
      mockActivities.getPost.mockResolvedValue(post({ state }));
      await postWorkflowV113(args);
      expect(mockActivities.postSocialPending).not.toHaveBeenCalled();
      expect(mockActivities.changeState).not.toHaveBeenCalled();
    }
  );

  it.each([{ state: 'DRAFT' }, { publishDate: '2099-01-01T00:00:00Z' }])(
    'leaves a post that changed while sleeping alone (%j)',
    async (move) => {
      mockActivities.getPostsList.mockResolvedValue([post(move)]);
      await postWorkflowV113(args);
      expect(mockActivities.postSocialPending).not.toHaveBeenCalled();
      expect(mockActivities.changeState).not.toHaveBeenCalled();
    }
  );

  it('allows the second read to project a released recurring post to the next interval', async () => {
    const recurring = { intervalInDays: 7, releaseId: 'previous' };
    mockActivities.getPost.mockResolvedValue(post(recurring));
    mockActivities.getPostsList.mockResolvedValue([
      post({ ...recurring, publishDate: '2025-05-08T12:00:00Z' }),
    ]);
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
    expect(mockStartChild).toHaveBeenCalledWith(
      postWorkflowV113,
      expect.objectContaining({
        args: [{ ...args, postNow: true }],
      })
    );
  });

  it('stops an obsolete repeat child after its post moves to drafts', async () => {
    mockActivities.getPost.mockResolvedValue(
      post({ state: 'PUBLISHED', intervalInDays: 7 })
    );
    mockActivities.getPostsList.mockResolvedValue([
      post({ state: 'DRAFT', intervalInDays: 7 }),
    ]);
    await postWorkflowV113({ ...args, postNow: true });
    expect(mockActivities.postSocialPending).not.toHaveBeenCalled();
    expect(mockActivities.changeState).not.toHaveBeenCalled();
  });

  it.each([undefined, 'publishing'])(
    'does not re-send a timed out publish with heartbeat %p',
    async (details) => {
      mockActivities.postSocialPending.mockRejectedValueOnce(timeout(details));
      await postWorkflowV113(args);
      expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
      expect(mockActivities.changeState).toHaveBeenCalledWith(
        'post',
        'ERROR',
        '[unconfirmed] Activity failed: Timed out',
        expect.any(Array)
      );
      expect(mockActivities.updatePost).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, 'finalizing'])(
    'does not re-arm a timed out finalize with heartbeat %p',
    async (details) => {
      mockActivities.postSocialPending.mockResolvedValue([pending]);
      mockActivities.checkPostStatus.mockResolvedValue(ready);
      mockActivities.finalizePost.mockRejectedValueOnce(timeout(details));
      await postWorkflowV113(args);
      expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
      expect(mockActivities.checkPostStatus).toHaveBeenCalledTimes(1);
      expect(mockActivities.finalizePost).toHaveBeenCalledTimes(1);
      expect(mockActivities.changeState).toHaveBeenCalledTimes(1);
      expect(mockActivities.changeState).toHaveBeenCalledWith(
        'post',
        'ERROR',
        '[unconfirmed] Activity failed: Timed out',
        expect.any(Array)
      );
      expect(mockActivities.updatePost).not.toHaveBeenCalled();
    }
  );

  it('retries a read-only timeout and finishes an accepted upload once, including the note', async () => {
    mockActivities.postSocialPending.mockResolvedValue([pending]);
    mockActivities.checkPostStatus
      .mockRejectedValueOnce(timeout())
      .mockResolvedValueOnce(ready);
    mockActivities.finalizePost.mockResolvedValueOnce(completed);
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
    expect(mockActivities.checkPostStatus).toHaveBeenCalledTimes(2);
    expect(mockActivities.finalizePost).toHaveBeenCalledWith(
      expect.anything(),
      ready.pendingData
    );
    expect(mockActivities.updatePost).toHaveBeenCalledWith(
      'post',
      'release',
      'url'
    );
    expect(mockActivities.setPostNote).toHaveBeenCalledWith(
      'post',
      'provider note'
    );
    expect(mockActivities.sendWebhooks).toHaveBeenCalledWith(
      'post',
      'org',
      'channel',
      'internal'
    );
    expect(mockActivities.changeState).not.toHaveBeenCalled();
  });

  it('delivers the right root when multiple publications share a placeholder ID', async () => {
    mockActivities.postSocialPending.mockResolvedValue([
      { ...result, postId: 'missing' },
    ]);
    await postWorkflowV113(args);
    expect(mockActivities.sendWebhooks).toHaveBeenCalledWith(
      'post',
      'org',
      'channel',
      'internal'
    );
  });

  it('rotates both tokens after a rejected publish', async () => {
    mockActivities.postSocialPending.mockRejectedValueOnce(
      activityFailure(new ApplicationFailure('expired', 'refresh_token'))
    );
    mockActivities.refreshTokenWithCause.mockResolvedValueOnce({
      accessToken: 'new',
      refreshToken: 'new-refresh',
    });
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(2);
    expect(mockActivities.postSocialPending).toHaveBeenLastCalledWith(
      expect.objectContaining({ token: 'new', refreshToken: 'new-refresh' }),
      expect.any(Array)
    );
    expect(mockActivities.changeState).not.toHaveBeenCalled();
  });

  it.each([
    ['bad_body', 'invalid media', 1],
    ['refresh_token', 'expired', 1],
    ['refresh_token', 'still expired', 5],
  ] as const)(
    'keeps the explicit %s rejection (%s) distinct from a lost response',
    async (type, reason, attempts) => {
      mockActivities.postSocialPending.mockRejectedValue(
        activityFailure(new ApplicationFailure(reason, type))
      );
      if (attempts > 1) {
        mockActivities.refreshTokenWithCause.mockResolvedValue({
          accessToken: 'rotated',
        });
      }
      await postWorkflowV113(args);
      expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(attempts);
      expect(mockActivities.changeState).toHaveBeenCalledWith(
        'post',
        'ERROR',
        `[${type}] ${reason}`,
        expect.any(Array)
      );
    }
  );

  it('does not retry a submitted mutation with an ambiguous provider response', async () => {
    mockActivities.postSocialPending.mockRejectedValueOnce(
      activityFailure(
        ApplicationFailure.nonRetryable(
          'Connection reset after submission',
          'bad_body',
          { unconfirmed: true }
        )
      )
    );
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
    expect(mockActivities.recordPostError).not.toHaveBeenCalled();
    expect(mockActivities.changeState).toHaveBeenCalledWith(
      'post',
      'ERROR',
      '[unconfirmed] Connection reset after submission',
      expect.any(Array)
    );
    expect(mockActivities.inAppNotification).toHaveBeenCalledWith(
      'org',
      expect.stringContaining("couldn't confirm"),
      expect.stringContaining('avoid duplicates'),
      true,
      false,
      'fail'
    );
    expect(mockActivities.updatePost).not.toHaveBeenCalled();
  });

  it('keeps the last read failure when status checks exhaust their error budget', async () => {
    mockActivities.postSocialPending.mockResolvedValue([pending]);
    mockActivities.checkPostStatus.mockRejectedValue(
      new Error('status unavailable')
    );
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
    expect(mockActivities.checkPostStatus).toHaveBeenCalledTimes(5);
    expect(mockActivities.changeState).toHaveBeenCalledWith(
      'post',
      'ERROR',
      '[unconfirmed] status unavailable',
      expect.any(Array)
    );
  });

  it.each([
    [timeout(), '[unconfirmed] Activity failed: Timed out'],
    [
      activityFailure(new ApplicationFailure('denied', 'bad_body')),
      '[bad_body] denied',
    ],
  ] as const)(
    'keeps the original finalize verdict if its notification fails (%s)',
    async (error, reason) => {
      mockActivities.postSocialPending.mockResolvedValue([pending]);
      mockActivities.checkPostStatus.mockResolvedValue(ready);
      mockActivities.finalizePost.mockRejectedValueOnce(error);
      mockActivities.inAppNotification.mockRejectedValueOnce(
        new Error('notification unavailable')
      );
      await postWorkflowV113(args);
      expect(mockActivities.changeState).toHaveBeenCalledTimes(1);
      expect(mockActivities.changeState).toHaveBeenCalledWith(
        'post',
        'ERROR',
        reason,
        expect.any(Array)
      );
    }
  );

  it('treats an expired token after submission as unconfirmed when it cannot be refreshed', async () => {
    mockActivities.postSocialPending.mockResolvedValue([pending]);
    mockActivities.checkPostStatus.mockRejectedValueOnce(
      activityFailure(new ApplicationFailure('expired', 'refresh_token'))
    );
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
    expect(mockActivities.changeState).toHaveBeenCalledWith(
      'post',
      'ERROR',
      '[unconfirmed] [refresh_token] expired',
      expect.any(Array)
    );
  });

  it('records an intermediate failure without prematurely reporting ERROR', async () => {
    mockActivities.postSocialPending.mockRejectedValueOnce(
      new Error('transient')
    );
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(2);
    expect(mockActivities.recordPostError).toHaveBeenCalledWith(
      'post',
      'transient',
      expect.any(Array)
    );
    expect(mockActivities.changeState).not.toHaveBeenCalled();
  });

  it('reports the actual last error when attempts are exhausted', async () => {
    mockActivities.postSocialPending.mockRejectedValue(new Error('transient'));
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(5);
    expect(mockActivities.recordPostError).toHaveBeenCalledTimes(4);
    expect(mockActivities.changeState).toHaveBeenCalledTimes(1);
    expect(mockActivities.changeState).toHaveBeenCalledWith(
      'post',
      'ERROR',
      '[unconfirmed] transient',
      expect.any(Array)
    );
  });

  it('does not repeat a publish after persistence failed', async () => {
    mockActivities.updatePost.mockRejectedValueOnce(
      new Error('could not save')
    );
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
    expect(mockActivities.changeState).toHaveBeenCalledTimes(1);
    expect(mockActivities.changeState).toHaveBeenCalledWith(
      'post',
      'ERROR',
      '[unconfirmed] could not save',
      expect.any(Array)
    );
    expect(mockActivities.sendWebhooks).not.toHaveBeenCalled();
  });

  it('continues delivery after a failed notification for an already saved publication', async () => {
    mockActivities.inAppNotification.mockRejectedValueOnce(
      new Error('could not notify')
    );
    await postWorkflowV113(args);
    expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
    expect(mockActivities.changeState).not.toHaveBeenCalled();
    expect(mockActivities.sendWebhooks).toHaveBeenCalledTimes(1);
  });

  describe('TikTok public ID follow-up', () => {
    const provisional = {
      ...result,
      postId: 'v_pub_file~v2-1.abc',
      releaseURL: 'https://www.tiktok.com/@creator',
    };
    const resolved = {
      status: 'resolved',
      id: '7482910384756192519',
      url: 'https://www.tiktok.com/@creator/video/7482910384756192519',
    };
    const integration = { ...post().integration, providerIdentifier: 'tiktok' };
    const expired = activityFailure(
      new ApplicationFailure('expired', 'refresh_token')
    );
    const lookup = mockActivities.resolveTikTokPostId;

    beforeEach(() => {
      mockActivities.getPostsList.mockResolvedValue([
        post({
          integration: { ...integration },
          image: JSON.stringify([{ path: 'clip.MP4' }]),
        }),
      ]);
      mockActivities.postSocialPending.mockResolvedValue([pending]);
      mockActivities.checkPostStatus.mockResolvedValue({
        ...provisional,
        status: 'completed',
        releaseLookup: { isPhoto: false },
      });
      lookup.mockResolvedValue({ status: 'pending' });
    });

    it('uses the guarded result for plugs without repeating the publish, save, or webhook', async () => {
      lookup
        .mockResolvedValueOnce({ status: 'pending' })
        .mockResolvedValueOnce(resolved);
      mockActivities.globalPlugs.mockResolvedValue([
        { type: 'global', totalRuns: 1, delay: 1 },
      ]);
      await postWorkflowV113(args);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(lookup).toHaveBeenCalledWith(
        integration,
        'post',
        provisional.postId,
        false
      );
      expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
      expect(mockActivities.updatePost).toHaveBeenCalledTimes(1);
      expect(mockActivities.updatePost).toHaveBeenCalledWith(
        'post',
        provisional.postId,
        provisional.releaseURL
      );
      expect(mockActivities.sendWebhooks).toHaveBeenCalledTimes(1);
      expect(mockActivities.sendWebhooks).toHaveBeenCalledWith(
        'post',
        'org',
        'channel',
        'internal'
      );
      expect(mockActivities.processPlug).toHaveBeenCalledWith(
        expect.objectContaining({ postId: resolved.id })
      );
    });

    it('passes the photo flag and stops at a stale row', async () => {
      mockActivities.checkPostStatus.mockResolvedValueOnce({
        ...provisional,
        status: 'completed',
        releaseLookup: { isPhoto: true },
      });
      lookup.mockResolvedValueOnce({ status: 'stale' });
      await postWorkflowV113(args);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledWith(
        integration,
        'post',
        provisional.postId,
        true
      );
      expect(mockActivities.changeState).not.toHaveBeenCalled();
    });

    it('bounds unresolved lookups to four delayed attempts', async () => {
      await postWorkflowV113(args);
      expect(lookup).toHaveBeenCalledTimes(4);
      expect(jest.mocked(sleep).mock.calls.slice(-4)).toEqual([
        ['1 minute'],
        ['3 minutes'],
        ['10 minutes'],
        ['30 minutes'],
      ]);
      expect(mockActivities.changeState).not.toHaveBeenCalled();
    });

    it.each([
      { postId: '' },
      { postId: 'missing' },
      { postId: resolved.id },
      { releaseURL: resolved.url },
      { releaseURL: 'https://www.tiktok.com/@creator/photo/123/' },
    ])('skips a result that needs no lookup (%j)', async (overrides) => {
      mockActivities.postSocialPending.mockResolvedValue([
        { ...provisional, ...overrides },
      ]);
      await postWorkflowV113(args);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('leaves TikTok Business release IDs to its own resolver', async () => {
      mockActivities.checkPostStatus.mockResolvedValueOnce({
        ...provisional,
        status: 'completed',
      });
      mockActivities.getPostsList.mockResolvedValue([
        post({
          integration: {
            ...integration,
            providerIdentifier: 'tiktok-business',
          },
        }),
      ]);
      await postWorkflowV113(args);
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'retries once with current credentials when another job rotated the token (%p)',
      async (rotated) => {
        lookup.mockRejectedValueOnce(expired).mockResolvedValueOnce(resolved);
        const latest = {
          ...integration,
          token: rotated ? 'new' : 'old',
          refreshToken: 'latest',
        };
        mockActivities.getIntegrationById.mockResolvedValueOnce({ ...latest });
        mockActivities.refreshTokenWithCause.mockResolvedValueOnce({
          accessToken: 'new',
          refreshToken: 'refreshed',
        });
        await postWorkflowV113(args);
        expect(mockActivities.getIntegrationById).toHaveBeenCalledWith(
          'org',
          'channel'
        );
        expect(mockActivities.refreshTokenWithCause).toHaveBeenCalledTimes(
          rotated ? 0 : 1
        );
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(lookup).toHaveBeenLastCalledWith(
          expect.objectContaining({
            token: 'new',
            refreshToken: rotated ? 'latest' : 'refreshed',
          }),
          'post',
          provisional.postId,
          false
        );
        expect(mockActivities.postSocialPending).toHaveBeenCalledTimes(1);
        expect(mockActivities.changeState).not.toHaveBeenCalled();
      }
    );

    it.each([null, { ...integration, disabled: true }, integration])(
      'stops cleanly if the connection is unavailable or refresh fails (%j)',
      async (latest) => {
        lookup.mockRejectedValueOnce(expired);
        mockActivities.getIntegrationById.mockResolvedValueOnce(latest);
        mockActivities.refreshTokenWithCause.mockResolvedValueOnce(false);
        await postWorkflowV113(args);
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(mockActivities.changeState).not.toHaveBeenCalled();
        expect(mockActivities.internalPlugs).toHaveBeenCalledTimes(1);
      }
    );

    it('retries transient lookups but stops on rejection without failing the live post', async () => {
      lookup
        .mockRejectedValueOnce(new Error('transient'))
        .mockRejectedValueOnce(
          activityFailure(new ApplicationFailure('denied', 'bad_body'))
        );
      await postWorkflowV113(args);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(mockActivities.changeState).not.toHaveBeenCalled();
      expect(mockActivities.internalPlugs).toHaveBeenCalledTimes(1);
    });
  });
});
