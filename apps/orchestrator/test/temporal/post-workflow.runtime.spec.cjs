const { Context } = require('@temporalio/activity');
const { ApplicationFailure } = require('@temporalio/common');
const { TestWorkflowEnvironment } = require('@temporalio/testing');
const { Worker, bundleWorkflowCode } = require('@temporalio/worker');
const { resolve } = require('node:path');

const taskQueue = 'post-workflow-runtime-proof';
const providerQueue = 'example';
const organizationId = 'org-runtime-proof';

function getPost(_orgId, postId) {
  return {
    id: postId,
    organizationId,
    state: 'QUEUE',
    publishDate: new Date(0).toISOString(),
    settings: '{}',
    integration: {
      id: postId,
      organizationId,
      providerIdentifier: 'example',
      name: 'fixture',
      disabled: false,
      refreshNeeded: false,
    },
  };
}

// Simulate a provider that accepted a request while the worker lost the
// response before sending any heartbeat. Worker shutdown cancels the stub.
function loseResponse() {
  return new Promise((_, reject) => {
    Context.current().cancellationSignal.addEventListener(
      'abort',
      () => reject(new Error('fixture stopped')),
      { once: true }
    );
  });
}

function bundle() {
  return bundleWorkflowCode({
    workflowsPath: resolve(__dirname, './post-workflow.test-workflows.ts'),
    webpackConfigHook(config) {
      for (const library of ['nestjs-libraries', 'helpers']) {
        config.resolve.alias[`@gitroom/${library}`] = resolve(
          __dirname,
          `../../../../libraries/${library}/src`
        );
      }
      for (const rule of config.module.rules) {
        if (
          rule.test?.test?.('.ts') &&
          rule.use?.loader?.includes('swc-loader')
        ) {
          // Use the SDK parser and avoid a machine-specific .swcrc baseUrl.
          rule.use.options.swcrc = false;
        }
      }
      return config;
    },
  });
}

it('executes V113 mutations once and replays V105 retry history', async () => {
  // The CLI dev server works on both x64 and ARM64. Its clock is real, so
  // exercise both three-minute heartbeat timeouts concurrently.
  const workflowBundle = await bundle();
  const env = await TestWorkflowEnvironment.createLocal({
    server: {
      ip: '127.0.0.1',
      ui: false,
      ...(process.env.TEMPORAL_CLI_PATH
        ? {
            executable: {
              type: 'existing-path',
              path: process.env.TEMPORAL_CLI_PATH,
            },
          }
        : {}),
    },
  });
  try {
    const events = new Map();
    function record(id, event) {
      if (!events.has(id)) events.set(id, []);
      events.get(id).push(event);
    }
    let legacyAttempts = 0;
    // Only the provider worker can publish. Route mistakes must fail here
    // instead of being masked by registering every activity on one queue.
    const providerActivities = {
      postSocial: async ({ id }) => {
        record(id, 'legacy publish');
        if (++legacyAttempts === 1) {
          throw ApplicationFailure.nonRetryable('transient', 'transient');
        }
        return [
          { postId: 'provider-post', releaseURL: 'https://example.test/post' },
        ];
      },
      postSocialPending: async ({ id }) => {
        record(id, 'publish');
        if (id === 'publish-timeout') return loseResponse();
        return [{ id, status: 'pending', pendingData: { upload: 'fixture' } }];
      },
      checkPostStatus: async ({ id }, pendingData) => {
        record(id, 'check');
        return { status: 'ready', pendingData };
      },
      finalizePost: async ({ id }) => {
        record(id, 'finalize');
        if (id === 'finalize-timeout') return loseResponse();
        return {
          status: 'completed',
          postId: 'provider-post',
          note: 'fixture note',
          releaseURL: 'https://example.test/post',
        };
      },
      internalPlugs: async () => [],
      globalPlugs: async () => [],
    };
    const activities = {
      getPost,
      getPostsList: async (orgId, postId) => [getPost(orgId, postId)],
      recordPostError: async (id) => record(id, 'diagnostic'),
      updatePost: async (id) => record(id, 'published'),
      setPostNote: async (id) => {
        record(id, 'note');
        return true;
      },
      changeState: async (id, state) => record(id, state),
      inAppNotification: async (_org, _title, message) => {
        const id = Context.current().info.workflowExecution.workflowId;
        if (message.includes("couldn't confirm")) record(id, 'unconfirmed');
      },
      sendWebhooks: async (postId, _org, _channel, kind = 'release') => {
        const id = Context.current().info.workflowExecution.workflowId;
        record(id, 'webhook ' + kind + ' ' + postId);
      },
    };
    const worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowBundle,
      activities,
    });
    const provider = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: providerQueue,
      activities: providerActivities,
    });
    await provider.runUntil(
      worker.runUntil(async () => {
        async function run(id, type = 'postWorkflowV113') {
          const handle = await env.client.workflow.start(type, {
            workflowId: id,
            taskQueue,
            workflowExecutionTimeout: '5 minutes',
            args: [{ taskQueue: providerQueue, postId: id, organizationId }],
          });
          await handle.result();
          return handle;
        }

        const legacy = await run('legacy', 'postWorkflowV105');
        expect(events.get('legacy')).toEqual([
          'legacy publish',
          'diagnostic',
          'legacy publish',
          'published',
          'webhook release provider-post',
        ]);
        await Worker.runReplayHistory(
          { workflowBundle },
          await legacy.fetchHistory()
        );

        const current = await run('pending-success');
        expect(events.get('pending-success')).toEqual([
          'publish',
          'check',
          'finalize',
          'published',
          'note',
          'webhook internal pending-success',
        ]);
        await Worker.runReplayHistory(
          { workflowBundle },
          await current.fetchHistory()
        );

        await Promise.all([run('publish-timeout'), run('finalize-timeout')]);
        expect(events.get('publish-timeout')).toEqual([
          'publish',
          'ERROR',
          'unconfirmed',
        ]);
        expect(events.get('finalize-timeout')).toEqual([
          'publish',
          'check',
          'finalize',
          'ERROR',
          'unconfirmed',
        ]);
      })
    );
  } finally {
    await env.teardown();
  }
}, 420_000);
