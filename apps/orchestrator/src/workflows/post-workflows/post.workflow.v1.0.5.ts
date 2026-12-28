import { PostActivity } from '@gitroom/orchestrator/activities/post.activity';
import {
  ActivityFailure,
  ApplicationFailure,
  log,
  patched,
  startChild,
  proxyActivities,
  sleep,
  defineSignal,
  setHandler,
} from '@temporalio/workflow';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { capitalize, sortBy } from 'lodash';
import { PostResponse } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { TypedSearchAttributes } from '@temporalio/common';
import { postId as postIdSearchParam } from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';

const proxyTaskQueue = (taskQueue: string) => {
  return proxyActivities<PostActivity>({
    startToCloseTimeout: '10 minute',
    taskQueue,
    retry: {
      maximumAttempts: 3,
      backoffCoefficient: 1,
      initialInterval: '2 minutes',
    },
  });
};

const {
  getPostsList,
  getPost,
  inAppNotification,
  changeState,
  recordPostError,
  updatePost,
  sendWebhooks,
  isCommentable,
} = proxyActivities<PostActivity>({
  startToCloseTimeout: '10 minute',
  retry: {
    maximumAttempts: 3,
    backoffCoefficient: 1,
    initialInterval: '2 minutes',
  },
});

const poke = defineSignal('poke');

const iterate = Array.from({ length: 5 });

const TIKTOK_VIDEO_ID_FOLLOWUP_DELAYS = [
  '1 minute',
  '3 minutes',
  '10 minutes',
  '30 minutes',
] as const;

function needsTikTokVideoIdFollowup(
  providerIdentifier: string | undefined,
  result: PostResponse | undefined
): boolean {
  if (providerIdentifier !== 'tiktok' || !result?.postId) {
    return false;
  }
  if (result.postId === 'missing' || /^\d+$/.test(result.postId)) {
    return false;
  }
  return !/\/(?:video|photo)\/\d+\/?$/.test(result.releaseURL || '');
}

function isTikTokPhotoPost(rawImage: string | null | undefined): boolean {
  if (!rawImage) {
    return false;
  }
  try {
    const parsed = JSON.parse(rawImage);
    const firstPath = Array.isArray(parsed) ? parsed[0]?.path : undefined;
    return typeof firstPath === 'string' && !hasExtension(firstPath, 'mp4');
  } catch {
    return false;
  }
}

function serializeWorkflowError(err: unknown): string {
  if (typeof err === 'string') {
    return err;
  }
  if (err instanceof ActivityFailure) {
    const cause = err.cause;
    if (cause instanceof ApplicationFailure) {
      const typePrefix = cause.type ? `[${cause.type}] ` : '';
      const detail = cause.message || err.message || 'Activity failed';
      return `${typePrefix}${detail}`;
    }
    if (cause instanceof Error && cause.message) {
      return `${err.message}: ${cause.message}`;
    }
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  try {
    const serialized = JSON.stringify(err);
    if (serialized && serialized !== '{}') {
      return serialized;
    }
  } catch {
    // fall through
  }
  return String(err);
}

export async function postWorkflowV105({
  taskQueue,
  postId,
  organizationId,
  postNow = false,
}: {
  taskQueue: string;
  postId: string;
  organizationId: string;
  postNow?: boolean;
}) {
  // Dynamic task queue, for concurrency
  const {
    postSocial,
    postComment,
    resolveTikTokPostId,
    getIntegrationById,
    refreshTokenWithCause,
    internalPlugs,
    globalPlugs,
    processInternalPlug,
    processPlug,
  } = proxyTaskQueue(taskQueue);

  let poked = false;
  setHandler(poke, () => {
    poked = true;
  });

  const startTime = new Date();
  // get all the posts and comments to post
  const firstPost = await getPost(organizationId, postId);

  // in case doesn't exists for some reason, fail it
  if (!firstPost) {
    await changeState(postId, 'ERROR', 'No Post');
    return;
  }

  if (!postNow && firstPost.state !== 'QUEUE') {
    await changeState(firstPost.id, 'ERROR', 'Already posted', [firstPost]);
    return;
  }

  // if it's a repeatable post, we should ignore this.
  if (!postNow) {
    await sleep(
      dayjs(firstPost.publishDate).isBefore(dayjs())
        ? 0
        : dayjs(firstPost.publishDate).diff(dayjs(), 'millisecond')
    );
  }

  const postsListBefore = await getPostsList(organizationId, postId);
  const [post] = postsListBefore;

  if (!post) {
    await changeState(postId, 'ERROR', 'No Post');
    return;
  }

  // if refresh is needed from last time, let's inform the user
  if (post.integration?.refreshNeeded) {
    await inAppNotification(
      post.organizationId,
      `We couldn't post to ${post.integration?.providerIdentifier} for ${post?.integration?.name}`,
      `We couldn't post to ${post.integration?.providerIdentifier} for ${post?.integration?.name} because you need to reconnect it. Please enable it and try again.`,
      true,
      false,
      'info'
    );

    await changeState(
      postsListBefore[0].id,
      'ERROR',
      'Refresh channel needed',
      postsListBefore
    );
    return;
  }

  // if it's disabled, inform the user
  if (post.integration?.disabled) {
    await inAppNotification(
      post.organizationId,
      `We couldn't post to ${post.integration?.providerIdentifier} for ${post?.integration?.name}`,
      `We couldn't post to ${post.integration?.providerIdentifier} for ${post?.integration?.name} because it's disabled. Please enable it and try again.`,
      true,
      false,
      'info'
    );

    await changeState(
      postsListBefore[0].id,
      'ERROR',
      'Channel disabled',
      postsListBefore
    );
    return;
  }

  // Do we need to post comment for this social?
  const toComment: boolean =
    postsListBefore.length === 1
      ? false
      : await isCommentable(post.integration);

  const postsList = toComment ? postsListBefore : [postsListBefore[0]];

  // list of all the saved results
  const postsResults: PostResponse[] = [];

  const deferErrorState = patched('defer-error-state-until-final-attempt');

  // iterate over the posts
  for (let i = 0; i < postsList.length; i++) {
    const before = postsResults.length;
    // this is a small trick to repeat an action in case of token refresh
    for (let attempt = 0; attempt < iterate.length; attempt++) {
      const isFinalAttempt = attempt === iterate.length - 1;
      try {
        // first post the main post
        if (i === 0) {
          postsResults.push(
            ...(await postSocial(post.integration as Integration, [
              postsList[i],
            ]))
          );

          // then post the comments if any
        } else {
          if (postsList[i].delay) {
            await sleep(60000 * Math.max(0, Number(postsList[i].delay ?? 0)));
          }

          postsResults.push(
            ...(await postComment(
              postsResults[0].postId,
              postsResults.length === 1
                ? undefined
                : postsResults[i - 1].postId,
              post.integration,
              [postsList[i]]
            ))
          );
        }

        // mark post as successful
        await updatePost(
          postsList[i].id,
          postsResults[i].postId,
          postsResults[i].releaseURL
        );

        if (i === 0) {
          // send notification on a sucessful post
          await inAppNotification(
            post.integration.organizationId,
            `Your post has been published on ${capitalize(
              post.integration.providerIdentifier
            )}`,
            `Your post has been published on ${capitalize(
              post.integration.providerIdentifier
            )} at ${postsResults[0].releaseURL}`,
            true,
            true
          );
        }

        // break the current while to move to the next post
        break;
      } catch (err) {
        // if token refresh is needed, do it and repeat
        if (
          err instanceof ActivityFailure &&
          err.cause instanceof ApplicationFailure &&
          err.cause.type === 'refresh_token'
        ) {
          const refresh = await refreshTokenWithCause(
            post.integration,
            err?.cause?.message || ''
          );
          if (!refresh || !refresh.accessToken) {
            await changeState(postsList[0].id, 'ERROR', err, postsList);
            return false;
          }

          post.integration.token = refresh.accessToken;
          if (refresh.refreshToken) {
            post.integration.refreshToken = refresh.refreshToken;
          }
          if (deferErrorState && isFinalAttempt) {
            await changeState(postsList[0].id, 'ERROR', err, postsList);
            return false;
          }
          continue;
        }

        // specific case for bad body errors (terminal, no retry)
        if (
          err instanceof ActivityFailure &&
          err.cause instanceof ApplicationFailure &&
          err.cause.type === 'bad_body'
        ) {
          await changeState(postsList[0].id, 'ERROR', err, postsList);
          await inAppNotification(
            post.organizationId,
            `Error posting${i === 0 ? ' ' : ' comments '}on ${
              post.integration?.providerIdentifier
            } for ${post?.integration?.name}`,
            `An error occurred while posting${i === 0 ? ' ' : ' comments '}on ${
              post.integration?.providerIdentifier
            }${err?.cause?.message ? `: ${err?.cause?.message}` : ``}`,
            true,
            false,
            'fail'
          );
          return false;
        }

        // Only mark the post ERROR after retries are exhausted; keep logging
        // and DB error diagnostics on intermediate retry rounds.
        if (!deferErrorState || isFinalAttempt) {
          await changeState(postsList[0].id, 'ERROR', err, postsList);
        } else {
          const errorSummary = serializeWorkflowError(err);
          log.warn('Post attempt failed; retrying before marking ERROR', {
            postId: postsList[0].id,
            attempt: attempt + 1,
            maxAttempts: iterate.length,
            isComment: i > 0,
            error: errorSummary,
          });
          try {
            await recordPostError(postsList[0].id, errorSummary, postsList);
          } catch (recordErr) {
            log.warn('Failed to persist intermediate post error', {
              postId: postsList[0].id,
              error:
                recordErr instanceof Error
                  ? recordErr.message
                  : String(recordErr),
            });
          }
        }
      }
    }

    if (postsResults.length === before) {
      // all retries exhausted without success
      return false;
    }
  }

  // send webhooks for the post
  await sendWebhooks(
    postsResults[0].postId,
    post.organizationId,
    post.integration.id
  );

  // If TikTok published without returning a numeric video ID yet, perform a
  // bounded follow-up lookup to backfill releaseId/releaseURL once TikTok
  // finishes indexing the post.
  if (
    needsTikTokVideoIdFollowup(
      post.integration?.providerIdentifier,
      postsResults[0]
    ) &&
    patched('tiktok-video-id-followup')
  ) {
    const isPhoto = isTikTokPhotoPost(postsList[0]?.image);
    for (const delay of TIKTOK_VIDEO_ID_FOLLOWUP_DELAYS) {
      await sleep(delay);
      try {
        const lookup = await resolveTikTokPostId(
          post.integration as Integration,
          postsList[0].id,
          postsResults[0].postId,
          isPhoto
        );
        if (lookup?.status === 'resolved') {
          postsResults[0].postId = lookup.id;
          postsResults[0].releaseURL = lookup.url;
          break;
        }
        if (lookup?.status === 'stale') {
          break;
        }
      } catch (err) {
        if (
          err instanceof ActivityFailure &&
          err.cause instanceof ApplicationFailure &&
          err.cause.type === 'refresh_token'
        ) {
          const latestIntegration = await getIntegrationById(
            post.organizationId,
            post.integration.id
          );
          if (
            !latestIntegration ||
            latestIntegration.deletedAt ||
            latestIntegration.disabled ||
            latestIntegration.refreshNeeded
          ) {
            log.warn(
              'TikTok video ID follow-up stopped: integration unavailable',
              {
                postId: postsList[0].id,
                publishId: postsResults[0].postId,
              }
            );
            break;
          }

          if (
            latestIntegration.token &&
            latestIntegration.token !== post.integration.token
          ) {
            // Another job already refreshed the token; sync snapshot before retrying.
            post.integration = latestIntegration;
          } else {
            const refresh = await refreshTokenWithCause(
              latestIntegration,
              err?.cause?.message || ''
            );
            if (!refresh || !refresh.accessToken) {
              log.warn(
                'TikTok video ID follow-up stopped: token refresh failed',
                {
                  postId: postsList[0].id,
                  publishId: postsResults[0].postId,
                }
              );
              break;
            }
            post.integration = {
              ...latestIntegration,
              token: refresh.accessToken,
              ...(refresh.refreshToken
                ? { refreshToken: refresh.refreshToken }
                : {}),
            };
          }

          try {
            const retryLookup = await resolveTikTokPostId(
              post.integration as Integration,
              postsList[0].id,
              postsResults[0].postId,
              isPhoto
            );
            if (retryLookup?.status === 'resolved') {
              postsResults[0].postId = retryLookup.id;
              postsResults[0].releaseURL = retryLookup.url;
              break;
            }
            if (retryLookup?.status === 'stale') {
              break;
            }
          } catch (retryErr) {
            log.warn(
              'TikTok video ID follow-up lookup failed after token refresh',
              {
                postId: postsList[0].id,
                publishId: postsResults[0].postId,
                error: serializeWorkflowError(retryErr),
              }
            );
            if (
              retryErr instanceof ActivityFailure &&
              retryErr.cause instanceof ApplicationFailure &&
              retryErr.cause.type === 'bad_body'
            ) {
              break;
            }
          }
          continue;
        }

        log.warn('TikTok video ID follow-up lookup failed', {
          postId: postsList[0].id,
          publishId: postsResults[0].postId,
          error: serializeWorkflowError(err),
        });

        if (
          err instanceof ActivityFailure &&
          err.cause instanceof ApplicationFailure &&
          err.cause.type === 'bad_body'
        ) {
          break;
        }
      }
    }
  }

  // load internal plugs like repost by other users
  const internalPlugsList = await internalPlugs(
    post.integration,
    JSON.parse(post.settings)
  );

  // load global plugs, like repost a post if it gets to a certain number of likes
  const globalPlugsList = (await globalPlugs(post.integration)).reduce(
    (all, current) => {
      for (let i = 1; i <= current.totalRuns; i++) {
        all.push({
          ...current,
          delay: current.delay * i,
        });
      }

      return all;
    },
    []
  );

  // Check if the post is repeatable
  const repeatPost = !post.intervalInDays
    ? []
    : [
        {
          type: 'repeat-post',
          delay:
            post.intervalInDays * 24 * 60 * 60 * 1000 -
            (new Date().getTime() - startTime.getTime()),
        },
      ];

  // Sort all the actions by delay, so we can process them in order
  const list = sortBy(
    [...internalPlugsList, ...globalPlugsList, ...repeatPost],
    'delay'
  );

  // process all the plugs in order, we are using while because in some cases we need to remove items from the list
  while (list.length > 0) {
    // get the next to process
    const todo = list.shift();

    // wait for the delay
    await sleep(Math.max(0, Number(todo.delay ?? 0)));

    // process internal plug
    if (todo.type === 'internal-plug') {
      for (const _ of iterate) {
        try {
          await processInternalPlug({ ...todo, post: postsResults[0].postId });
        } catch (err) {
          if (
            err instanceof ActivityFailure &&
            err.cause instanceof ApplicationFailure &&
            err.cause.type === 'refresh_token'
          ) {
            const refresh = await refreshTokenWithCause(
              await getIntegrationById(organizationId, todo.integration),
              err?.cause?.message || ''
            );
            if (!refresh || !refresh.accessToken) {
              break;
            }

            continue;
          }

          if (
            err instanceof ActivityFailure &&
            err.cause instanceof ApplicationFailure &&
            err.cause.type === 'bad_body'
          ) {
            break;
          }

          continue;
        }
        break;
      }
    }

    // process global plug
    if (todo.type === 'global') {
      for (const _ of iterate) {
        try {
          const process = await processPlug({
            ...todo,
            postId: postsResults[0].postId,
          });
          if (process) {
            const toDelete = list
              .reduce((all, current, index) => {
                if (current.plugId === todo.plugId) {
                  all.push(index);
                }

                return all;
              }, [])
              .reverse();

            for (const index of toDelete) {
              list.splice(index, 1);
            }
          }
        } catch (err) {
          if (
            err instanceof ActivityFailure &&
            err.cause instanceof ApplicationFailure &&
            err.cause.type === 'refresh_token'
          ) {
            const refresh = await refreshTokenWithCause(
              post.integration,
              err?.cause?.message || ''
            );
            if (!refresh || !refresh.accessToken) {
              break;
            }

            continue;
          }

          if (
            err instanceof ActivityFailure &&
            err.cause instanceof ApplicationFailure &&
            err.cause.type === 'bad_body'
          ) {
            break;
          }

          continue;
        }

        break;
      }
    }

    // process repeat post in a new workflow, this is important so the other plugs can keep running
    if (todo.type === 'repeat-post') {
      await startChild(postWorkflowV105, {
        parentClosePolicy: 'ABANDON',
        args: [
          {
            taskQueue,
            postId,
            organizationId,
            postNow: true,
          },
        ],
        workflowId: `post_${post.id}_${makeId(10)}`,
        typedSearchAttributes: new TypedSearchAttributes([
          {
            key: postIdSearchParam,
            value: postId,
          },
        ]),
      });
    }
  }
}
