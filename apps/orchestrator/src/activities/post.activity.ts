import { Injectable } from '@nestjs/common';
import {
  Activity,
  ActivityMethod,
  TemporalService,
} from 'nestjs-temporal-core';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import {
  NotificationService,
  NotificationType,
} from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { Integration, Post, State } from '@prisma/client';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { timer } from '@gitroom/helpers/utils/timer';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { isOwnUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { TypedSearchAttributes } from '@temporalio/common';
import { activityInfo } from '@temporalio/activity';
import {
  organizationId,
  postId as postIdSearchParam,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { webhookTransport } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.transport';
import {
  setHeartbeatDetails,
  withHeartbeat,
} from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import {
  BadBody,
  Disconnect,
  PublishedWithError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

// Drops fields the workflow and downstream activities never read — biggest wins are `error` (grows per retry) and `childrenPost` (Prisma side-loads it on every recursive row).
function slimPost(post: any) {
  if (!post) return post;
  const {
    error,
    childrenPost,
    tags,
    description,
    title,
    submittedForOrderId,
    submittedForOrganizationId,
    submittedForOrder,
    submittedForOrganization,
    lastMessageId,
    parentPostId,
    approvedSubmitForOrder,
    deletedAt,
    createdAt,
    updatedAt,
    payoutProblems,
    comments,
    errors,
    ...rest
  } = post;
  return rest;
}

// An outage can delay the first publication indefinitely. Only a recorded
// release lets us treat a past QUEUE date as an old recurring anchor. Repeat
// children already in PUBLISHED still run immediately.
const REANCHOR_GRACE_MS = 2 * 60 * 60 * 1000;

function reanchorInterval(post: any) {
  if (!post?.intervalInDays || post.state !== State.QUEUE || !post.releaseId) {
    return post;
  }

  const interval = post.intervalInDays * 24 * 60 * 60 * 1000;
  const late = Date.now() - new Date(post.publishDate).getTime();
  if (late <= REANCHOR_GRACE_MS) {
    return post;
  }

  const next =
    new Date(post.publishDate).getTime() +
    Math.ceil(late / interval) * interval;

  return { ...post, publishDate: new Date(next) };
}

@Injectable()
@Activity()
export class PostActivity {
  constructor(
    private _postService: PostsService,
    private _notificationService: NotificationService,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _webhookService: WebhooksService,
    private _temporalService: TemporalService,
    private _subscriptionService: SubscriptionService
  ) {}

  @ActivityMethod()
  async getIntegrationById(orgId: string, id: string) {
    return this._integrationService.getIntegrationById(orgId, id);
  }

  @ActivityMethod()
  async searchForMissingThreeHoursPosts() {
    const list = await this._postService.searchForMissingThreeHoursPosts();
    for (const post of list) {
      // the list can be long, the post may have been published since it was loaded
      const current = await this._postService.getPostState(post.id);
      if (current?.state !== 'QUEUE') {
        continue;
      }

      await this._temporalService.client
        .getRawClient()
        .workflow.signalWithStart('postWorkflowV113', {
          workflowId: `post_${post.id}`,
          taskQueue: 'main',
          signal: 'poke',
          workflowIdConflictPolicy: 'USE_EXISTING',
          signalArgs: [],
          args: [
            {
              taskQueue: post.integration.providerIdentifier
                .split('-')[0]
                .toLowerCase(),
              postId: post.id,
              organizationId: post.organizationId,
            },
          ],
          typedSearchAttributes: new TypedSearchAttributes([
            {
              key: postIdSearchParam,
              value: post.id,
            },
            {
              key: organizationId,
              value: post.organizationId,
            },
          ]),
        });
    }
  }

  // true when it is the first post of its channel with a note
  @ActivityMethod()
  async setPostNote(id: string, note: string) {
    return this._postService.setNote(id, note);
  }

  @ActivityMethod()
  async updatePost(id: string, postId: string, releaseURL: string) {
    const published = await this._postService.updatePost(
      id,
      postId,
      releaseURL
    );
    // Only the root starts a streak. Pending providers can spend many checks
    // preparing media before they publish anything, or fail without posting.
    if (!published.parentPostId) {
      await this.startStreak(published.organizationId);
    }
  }

  @ActivityMethod()
  async getPost(orgId: string, postId: string) {
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        orgId
      );
      if (!subscription) {
        return false;
      }
    }
    await this._postService.waitForScheduleChange(orgId, postId);
    const post = await this._postService.getPostById(postId, orgId);
    if (!post || post.deletedAt) {
      return false;
    }

    return reanchorInterval(post);
  }

  @ActivityMethod()
  async getPostsList(orgId: string, postId: string) {
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        orgId
      );
      if (!subscription) {
        return [];
      }
    }

    await this._postService.waitForScheduleChange(orgId, postId);
    const getPosts = await this._postService.getPostsRecursively(
      postId,
      true,
      orgId
    );
    if (!getPosts || getPosts.length === 0 || getPosts[0].parentPostId) {
      return [];
    }

    // only the root drives the pre-publish sleep and the repeat schedule,
    // the rest are comments
    const [root, ...comments] = getPosts.map(slimPost);
    return [reanchorInterval(root), ...comments];
  }

  @ActivityMethod()
  async isCommentable(integration: Integration) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    // The workflow checks this before publishing. A channel with an older
    // grant can still publish its root and deliver the publication webhook.
    return (
      !!getIntegration.comment &&
      !getIntegration.commentRestriction?.(integration)
    );
  }

  @ActivityMethod()
  async postComment(
    postId: string,
    lastPostId: string | undefined,
    integration: Integration,
    posts: Post[]
  ) {
    integration = await this._integrationService.decryptTokens(integration);

    // V113 and V108 rely on this heartbeat during long media operations.
    // Older runs without a heartbeat timeout continue to use the same activity.
    return withHeartbeat(() =>
      this.handleDisconnect(integration, async () => {
        const getIntegration = this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        );

        const newPosts = await this._postService.updateTags(
          integration.organizationId,
          posts
        );

        return getIntegration.comment(
          integration.internalId,
          postId,
          lastPostId,
          integration.token,
          await Promise.all(
            (newPosts || []).map(async (p) => ({
              id: p.id,
              message: stripHtmlValidation(
                getIntegration.editor,
                p.content,
                true,
                false,
                !/<\/?[a-z][\s\S]*>/i.test(p.content),
                getIntegration.mentionFormat
              ),
              settings: JSON.parse(p.settings || '{}'),
              media: await this._postService.updateMedia(
                p.id,
                JSON.parse(p.image || '[]'),
                getIntegration?.convertToJPEG || false
              ),
            }))
          ),
          integration
        );
      })
    );
  }

  @ActivityMethod()
  async postSocial(integration: Integration, posts: Post[]) {
    return this.postSocialInternal(integration, posts, false);
  }

  // Used by postWorkflowV106 and up: providers that implement `postPending`
  // return a `pending` response the workflow resolves via checkPostStatus /
  // finalizePost. Older workflow versions keep calling `postSocial` and get
  // the old blocking behavior.
  @ActivityMethod()
  async postSocialPending(integration: Integration, posts: Post[]) {
    return this.postSocialInternal(integration, posts, true);
  }

  // For the providers with refreshRepeat: a token the platform rejects on the
  // finalize call means nothing was published, so the token is refreshed and
  // the call runs once more here, inside the activity. The workflows - frozen
  // once on main - refresh the token as well, but then go back to
  // checkPostStatus first, where a provider that arms and confirms its create
  // finds its own confirmed attempt and stops with a "may have already
  // published" warning for a post that was never created. When the token
  // cannot be refreshed the error goes to the workflow like before.
  private async refreshAndRepeat<T>(
    integration: Integration,
    func: (integration: Integration) => Promise<T>
  ): Promise<T> {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      return await func(integration);
    } catch (err) {
      if (!(err instanceof RefreshToken) || !getIntegration.refreshRepeat) {
        throw err;
      }

      setHeartbeatDetails(`${integration.providerIdentifier}: refresh token`);
      const refresh = await this._refreshIntegrationService
        .refresh(integration, err.message || '')
        .catch(() => false as const);
      if (!refresh || !refresh.accessToken) {
        throw err;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return func({
        ...integration,
        token: refresh.accessToken,
        refreshToken: refresh.refreshToken || integration.refreshToken,
      });
    }
  }

  // A Disconnect error means the platform will keep rejecting this channel no
  // matter how many token refreshes (e.g. TikTok's daily active user cap):
  // mark the channel as needing a re-connect and notify the user, then rethrow
  // as BadBody so every workflow version - frozen once on main - treats it as
  // a terminal error without needing a new workflow.
  private async handleDisconnect<T>(
    integration: Integration,
    func: () => Promise<T>
  ): Promise<T> {
    try {
      return await func();
    } catch (err) {
      if (err instanceof Disconnect) {
        try {
          await this._integrationService.disconnectChannel(
            integration.organizationId,
            integration,
            err.message
          );
        } catch (e) {
          /**empty**/
        }

        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          err.message
        );
      }

      // The post is live but a follow-up mutation failed: keep its platform
      // id / URL on the post, then fail it as BadBody like any other error.
      if (err instanceof PublishedWithError) {
        try {
          await this._postService.updateResolvedRelease(
            err.postDbId,
            integration.organizationId,
            err.releaseId,
            err.releaseURL
          );
        } catch (e) {
          /**empty**/
        }

        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          err.message
        );
      }

      throw err;
    }
  }

  private async postSocialInternal(
    integration: Integration,
    posts: Post[],
    allowPending: boolean
  ) {
    // The channel still holds the account id of the login step: no page was
    // selected, so the platform would reject the post. Thrown as BadBody so
    // every workflow version - frozen once on main - fails the post with this
    // message without needing a new workflow. A finished channel can hold the
    // page id in both fields, so a provider that knows its page ids is asked.
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (
      getIntegration?.pageRequiredToPost &&
      !!integration.rootInternalId &&
      integration.internalId === integration.rootInternalId &&
      !getIntegration.isPageId?.(integration.internalId)
    ) {
      throw new BadBody(
        integration.providerIdentifier,
        JSON.stringify({}),
        Buffer.from('{}'),
        'The connection of this channel was not finished. Please finish connecting it and select the page or account to post to, then try again.'
      );
    }

    integration = await this._integrationService.decryptTokens(integration);

    // V113 and V108 rely on this heartbeat during long media operations.
    // Older runs without a heartbeat timeout continue to use the same activity.
    return withHeartbeat(() =>
      this.handleDisconnect(integration, () =>
        this.postSocialBody(integration, posts, allowPending)
      )
    );
  }

  private async postSocialBody(
    integration: Integration,
    posts: Post[],
    allowPending: boolean
  ) {
    // Stage markers: whatever ran last is what a timed-out activity reports.
    // Providers that go through this.fetch overwrite these with the exact URL;
    // the ones on their own HTTP client (x, youtube, bluesky) are still
    // narrowed down to the step they hung on.
    setHeartbeatDetails('subscription lookup');
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        integration.organizationId
      );

      if (!subscription) {
        throw new Error('No active subscription found for this organization.');
      }
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    setHeartbeatDetails('update tags');
    const newPosts = await this._postService.updateTags(
      integration.organizationId,
      posts
    );

    setHeartbeatDetails('resolve media');
    const mappedPosts = await Promise.all(
      (newPosts || []).map(async (p) => ({
        id: p.id,
        message: stripHtmlValidation(
          getIntegration.editor,
          p.content,
          true,
          false,
          !/<\/?[a-z][\s\S]*>/i.test(p.content),
          getIntegration.mentionFormat,
          !!getIntegration.inlineImages?.(JSON.parse(p.settings || '{}'))
        ),
        settings: JSON.parse(p.settings || '{}'),
        media: await this._postService.updateMedia(
          p.id,
          JSON.parse(p.image || '[]'),
          getIntegration?.convertToJPEG || false
        ),
      }))
    );

    // V101–V104 loaded their posts before the scheduling sleep. A legacy
    // activity can outlive TERMINATE_EXISTING, even when the replacement
    // has the same post ID and date. Wait for the edit, then check the
    // exact originating run before making an irreversible provider call.
    if (!allowPending && posts[0]) {
      await this._postService.waitForScheduleChange(
        integration.organizationId,
        posts[0].id
      );
      const origin = activityInfo().workflowExecution;
      if (!origin?.runId) {
        throw new Error('Missing originating publish workflow');
      }
      const handle = await this._temporalService.client.getWorkflowHandle(
        origin.workflowId,
        origin.runId
      );
      if ((await handle.describe()).status.name !== 'RUNNING') {
        throw new BadBody(
          integration.providerIdentifier,
          '{}',
          '{}',
          'The original publish workflow is no longer running.'
        );
      }
    }

    setHeartbeatDetails(`${integration.providerIdentifier}: publish`);
    const postNow =
      allowPending && getIntegration.postPending
        ? await getIntegration.postPending(
            integration.internalId,
            integration.token,
            mappedPosts,
            integration
          )
        : await getIntegration.post(
            integration.internalId,
            integration.token,
            mappedPosts,
            integration
          );

    // Keep the blocking activity's behavior for older workflows. Pending-capable
    // workflows start the streak in updatePost after confirmation instead.
    if (!allowPending && postNow[0] && postNow[0].status !== 'pending') {
      setHeartbeatDetails(
        `${integration.providerIdentifier}: published, streak`
      );
      await this.startStreak(integration.organizationId);
    }
    return postNow;
  }

  // Best effort: streak maintenance must never fail a successful publication.
  private async startStreak(orgId: string) {
    try {
      const workflows = this._temporalService.client.getRawClient().workflow;
      const workflowId = `streak_${orgId}`;
      const previous = await workflows
        .getHandle(workflowId)
        .describe()
        .catch(() => undefined);
      const running = previous?.status.name === 'RUNNING';
      if (running && previous.type === 'streakWorkflowV2') {
        return;
      }

      // A legacy timer would end this streak 24 hours after the previous
      // post. Replace that timer once, just as the legacy publisher did.
      // V2 checks for newer posts itself and keeps its existing run.
      await workflows.start('streakWorkflowV2', {
        args: [{ organizationId: orgId }],
        workflowId,
        taskQueue: 'main',
        workflowIdConflictPolicy:
          running && previous.type === 'streakWorkflow'
            ? 'TERMINATE_EXISTING'
            : 'USE_EXISTING',
        typedSearchAttributes: new TypedSearchAttributes([
          {
            key: organizationId,
            value: orgId,
          },
        ]),
      });
    } catch (err) {
      /**empty**/
    }
  }

  @ActivityMethod()
  async checkPostStatus(integration: Integration, pendingData: any) {
    integration = await this._integrationService.decryptTokens(integration);
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return this.handleDisconnect(integration, () =>
      getIntegration.checkPostStatus(
        integration.token,
        pendingData,
        integration
      )
    );
  }

  @ActivityMethod()
  async finalizePost(integration: Integration, pendingData: any) {
    integration = await this._integrationService.decryptTokens(integration);
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return withHeartbeat(() =>
      this.handleDisconnect(integration, () =>
        this.refreshAndRepeat(integration, (current) =>
          getIntegration.finalizePost(current.token, pendingData, current)
        )
      )
    );
  }

  @ActivityMethod()
  async inAppNotification(
    orgId: string,
    subject: string,
    message: string,
    sendEmail = false,
    digest = false,
    type: NotificationType = 'success'
  ) {
    await this._notificationService.inAppNotification(
      orgId,
      subject,
      message,
      sendEmail,
      digest,
      type
    );
  }

  @ActivityMethod()
  async globalPlugs(integration: Integration) {
    return this._postService.checkPlugs(
      integration.organizationId,
      integration.providerIdentifier,
      integration.id
    );
  }

  @ActivityMethod()
  async changeState(id: string, state: State, err?: any, body?: any) {
    await this._postService.changeState(id, state, err, body);
  }

  @ActivityMethod()
  async recordPostError(id: string, err?: any, body?: any) {
    await this._postService.recordPostError(id, err, body);
  }

  @ActivityMethod()
  async resolveTikTokPostId(
    integration: Integration,
    postId: string,
    publishId: string,
    isPhoto = false
  ): Promise<
    | { status: 'resolved'; id: string; url: string }
    | { status: 'pending' }
    | { status: 'stale' }
  > {
    const currentPost = await this._postService.getPostById(
      postId,
      integration.organizationId
    );
    if (
      !currentPost ||
      currentPost.deletedAt ||
      currentPost.state !== 'PUBLISHED' ||
      currentPost.integrationId !== integration.id ||
      currentPost.releaseId !== publishId
    ) {
      return { status: 'stale' };
    }

    const currentIntegration =
      await this._integrationService.getIntegrationById(
        integration.organizationId,
        integration.id
      );
    if (
      !currentIntegration ||
      currentIntegration.deletedAt ||
      currentIntegration.disabled ||
      currentIntegration.inBetweenSteps ||
      currentIntegration.providerIdentifier !==
        integration.providerIdentifier ||
      currentIntegration.refreshNeeded
    ) {
      return { status: 'stale' };
    }

    const provider = this._integrationManager.getSocialIntegration(
      currentIntegration.providerIdentifier
    ) as {
      resolvePublishedPost?: (
        profile: string | null | undefined,
        publishId: string,
        accessToken: string,
        isPhoto?: boolean
      ) => Promise<{ id: string; url: string } | null>;
    };

    if (typeof provider?.resolvePublishedPost !== 'function') {
      return { status: 'stale' };
    }

    const resolved = await provider.resolvePublishedPost(
      currentIntegration.profile,
      publishId,
      currentIntegration.token,
      isPhoto
    );

    if (!resolved) {
      return { status: 'pending' };
    }

    const updated = await this._postService.updatePublishedReleaseIfMatching(
      postId,
      publishId,
      resolved.id,
      resolved.url,
      {
        organizationId: integration.organizationId,
        integrationId: integration.id,
        releaseURL: currentPost.releaseURL,
        publishedAt: currentPost.publishedAt,
      }
    );

    if (!updated) {
      return { status: 'stale' };
    }

    return {
      status: 'resolved',
      id: resolved.id,
      url: resolved.url,
    };
  }

  @ActivityMethod()
  async internalPlugs(integration: Integration, settings: any) {
    return this._postService.checkInternalPlug(
      integration,
      integration.organizationId,
      integration.id,
      settings
    );
  }

  @ActivityMethod()
  async sendWebhooks(
    postId: string,
    orgId: string,
    integrationId: string,
    kind: 'internal' | 'release' = 'release'
  ) {
    // Publishing has completed. Webhook failures must not replay the send.
    try {
      const webhooks = (
        await this._webhookService.getWebhooksForDelivery(orgId)
      ).filter(
        (hook) =>
          !isOwnUrl(hook.url) &&
          (hook.integrations.length === 0 ||
            hook.integrations.some((i) => i.integration.id === integrationId))
      );
      if (!webhooks.length) {
        return;
      }
      const post = await this._postService.getPostByForWebhookId(
        postId,
        integrationId,
        orgId,
        kind
      );
      if (post.length !== 1) {
        console.warn('Skipping webhook without a unique post', integrationId);
        return;
      }
      await Promise.allSettled(
        webhooks.map((hook) => webhookTransport.sendJson(hook.url, post))
      );
    } catch {
      console.error(`Unable to prepare webhook delivery for post ${postId}`);
    }
  }
  @ActivityMethod()
  async processPlug(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    return this._integrationService.processPlugs(data);
  }

  @ActivityMethod()
  async processInternalPlug(data: {
    post: string;
    originalIntegration: string;
    integration: string;
    plugName: string;
    orgId: string;
    delay: number;
    information: any;
  }) {
    await this._integrationService.processInternalPlug(data);
  }

  @ActivityMethod()
  async refreshToken(
    integration: Integration
  ): Promise<false | AuthTokenDetails> {
    // The workflows call this from their catch block, an error thrown here
    // would fail the whole run: a token that cannot be read is answered like
    // a refresh that did not work, without flagging the channel
    try {
      integration = await this._integrationService.decryptTokens(integration);
    } catch (err) {
      console.error(
        `Could not read the tokens of integration ${integration?.id}:`,
        (err as Error)?.message
      );
      return false;
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        (err as Error)?.message || ''
      );
      return false;
    }
  }

  @ActivityMethod()
  async refreshTokenWithCause(
    integration: Integration,
    cause: string
  ): Promise<false | AuthTokenDetails> {
    // The workflows call this from their catch block, an error thrown here
    // would fail the whole run: a token that cannot be read is answered like
    // a refresh that did not work, without flagging the channel
    try {
      integration = await this._integrationService.decryptTokens(integration);
    } catch (err) {
      console.error(
        `Could not read the tokens of integration ${integration?.id}:`,
        (err as Error)?.message
      );
      return false;
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration,
        cause
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        cause || (err as Error)?.message || ''
      );
      return false;
    }
  }
}
