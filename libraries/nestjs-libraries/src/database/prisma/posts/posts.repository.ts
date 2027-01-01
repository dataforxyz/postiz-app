import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { Post as PostBody } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';
import {
  APPROVED_SUBMIT_FOR_ORDER,
  CreationMethod,
  Integration,
  Post,
  State,
} from '@prisma/client';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.list.dto';
import { SearchPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/search.posts.dto';
import striptags from 'striptags';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import weekOfYear from 'dayjs/plugin/weekOfYear';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import utc from 'dayjs/plugin/utc';
import { v4 as uuidv4 } from 'uuid';
import { capitalize } from 'lodash';
import { CreateTagDto } from '@gitroom/nestjs-libraries/dtos/posts/create.tag.dto';
import {
  EncryptionService,
  integrationEncryptedFields,
} from '@gitroom/nestjs-libraries/services/encryption.service';

dayjs.extend(isoWeek);
dayjs.extend(weekOfYear);
dayjs.extend(isSameOrAfter);
dayjs.extend(utc);

const integrationScope = (allowedIntegrationIds?: string[]) =>
  allowedIntegrationIds?.length
    ? { integrationId: { in: allowedIntegrationIds } }
    : {};

@Injectable()
export class PostsRepository {
  constructor(
    private _post: PrismaRepository<'post' | '$transaction' | '$queryRaw'>,
    private _popularPosts: PrismaRepository<'popularPosts'>,
    private _comments: PrismaRepository<'comments'>,
    private _tags: PrismaRepository<'tags'>,
    private _tagsPosts: PrismaRepository<'tagsPosts'>,
    private _errors: PrismaRepository<'errors'>,
    private _encryptionService: EncryptionService
  ) {}

  // A post that was loaded with its whole channel carries the tokens of the
  // channel the way they are stored, so they are decrypted like in the
  // integration repository
  private async decryptIntegration<
    T extends { integration?: Integration | null }
  >(post: T | null) {
    return post?.integration
      ? {
          ...post,
          integration: await this._encryptionService.decryptFields(
            post.integration,
            integrationEncryptedFields
          ),
        }
      : post;
  }

  searchForMissingThreeHoursPosts() {
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
        },
        publishDate: {
          gte: dayjs.utc().subtract(2, 'day').toDate(),
          lt: dayjs.utc().toDate(),
        },
        state: 'QUEUE',
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        organizationId: true,
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
        publishDate: true,
      },
    });
  }

  getPostState(id: string) {
    return this._post.model.post.findUnique({
      where: {
        id,
        deletedAt: null,
        parentPostId: null,
        publishDate: { lt: dayjs.utc().toDate() },
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
        },
      },
      select: {
        state: true,
      },
    });
  }

  getOldPosts(orgId: string, date: string) {
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
        },
        organizationId: orgId,
        publishDate: {
          lte: dayjs(date).toDate(),
        },
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: {
        publishDate: 'desc',
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  updateImages(id: string, images: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        image: images,
      },
    });
  }

  getPostUrls(orgId: string, ids: string[]) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        id: {
          in: ids,
        },
      },
      select: {
        id: true,
        releaseURL: true,
      },
    });
  }

  // Post.error persists the raw serialized workflow failure; only curated
  // provider messages are surfaced to the calendar and the public API —
  // bad_body failures whose message came from a provider handleErrors
  // mapping or a hand-written provider throw (unmapped API responses carry
  // the 'Unknown Error' placeholder instead). Internal debug strings (e.g.
  // 'No Post') and unmapped failures come out as null, except the two
  // unconfirmed-post strings and timeouts, which get the notification's text,
  // and the reconnect / disabled channel stops, which get a fixed text.
  private curatedError(
    error?: string | null,
    integration?: { providerIdentifier: string; name: string }
  ): string | null {
    if (!error) {
      return null;
    }
    // the post may be live, but the platform never gave a final status
    const unconfirmed = `Your post was sent to ${capitalize(
      integration?.providerIdentifier
    )}, but we couldn't confirm it was published. Please check your ${
      integration?.name
    } account before posting again to avoid duplicates.`;
    if (
      error.startsWith('[unconfirmed] ') ||
      error === 'Could not confirm the post status' ||
      error === 'Could not publish after several attempts'
    ) {
      return unconfirmed;
    }
    const reconnect = `We couldn't post to ${capitalize(
      integration?.providerIdentifier
    )} because your ${integration?.name} channel needs to be reconnected.`;
    if (
      error === 'Refresh channel needed' ||
      error.startsWith('[refresh_token] ')
    ) {
      return reconnect;
    }
    if (error === 'Channel disabled') {
      return `We couldn't post to ${capitalize(
        integration?.providerIdentifier
      )} because your ${integration?.name} channel is disabled.`;
    }
    // Newer workflows persist a typed message instead of a Temporal failure.
    // Keep arbitrary exception text and empty provider errors private.
    if (error.startsWith('[bad_body] ')) {
      const message = error.slice('[bad_body] '.length).trim();
      return message &&
        message !== 'Unknown Error' &&
        message !== 'Activity failed'
        ? message
        : null;
    }
    try {
      const parsed = JSON.parse(error);
      if (parsed?.failure?.cause?.timeoutFailureInfo) {
        return unconfirmed;
      }
      const [type, message] = parsed?.cause?.failure?.message
        ? [parsed?.cause?.type, parsed?.cause?.failure?.message]
        : [
            parsed?.failure?.cause?.applicationFailureInfo?.type,
            parsed?.failure?.cause?.message,
          ];
      if (type === 'refresh_token') {
        return reconnect;
      }
      return type === 'bad_body' && message && message !== 'Unknown Error'
        ? message
        : null;
    } catch (err) {
      return null;
    }
  }

  async getPosts(
    orgId: string,
    query: GetPostsDto,
    allowedIntegrationIds?: string[],
    includeAttachments = false,
    providers?: string[]
  ) {
    // Use the provided start and end dates directly
    const startDate = dayjs.utc(query.startDate).toDate();
    const endDate = dayjs.utc(query.endDate).toDate();

    const whereBase = {
      AND: [
        {
          OR: [
            {
              organizationId: orgId,
            },
          ],
        },
      ],
      integration: {
        deletedAt: null as any,
        organizationId: orgId,
        ...(allowedIntegrationIds?.length
          ? { id: { in: allowedIntegrationIds } }
          : {}),
        ...(query.customer ? { customerId: query.customer } : {}),
        ...(providers ? { providerIdentifier: { in: providers } } : {}),
      },
      deletedAt: null as Date | null,
      parentPostId: null as string | null,
    };

    const select = {
      id: true,
      content: true,
      publishDate: true,
      releaseURL: true,
      releaseId: true,
      state: true,
      error: true,
      note: true,
      intervalInDays: true,
      group: true,
      creationMethod: true,
      settings: true,
      ...(includeAttachments ? { image: true } : {}),
      tags: {
        where: {
          tag: {
            deletedAt: null as Date | null,
          },
        },
        select: {
          tag: true,
        },
      },
      integration: {
        select: {
          id: true,
          providerIdentifier: true,
          name: true,
          picture: true,
        },
      },
    };

    // The posts of the range and the repeating posts are loaded separately: as
    // one query ("in the range OR repeating") PostgreSQL can't use the
    // [organizationId, publishDate] index and reads every post of the
    // organization from disk, whatever the range is.
    const [inRange, repeating] = await Promise.all([
      this._post.model.post.findMany({
        where: {
          ...whereBase,
          publishDate: {
            gte: startDate,
            lte: endDate,
          },
          intervalInDays: null,
        },
        select,
      }),
      this._post.model.post.findMany({
        where: {
          ...whereBase,
          intervalInDays: {
            not: null,
          },
        },
        select,
      }),
    ]);

    const list = [...inRange, ...repeating];

    // This runs on the request thread, so keep it linear: push into one array
    // (spreading the accumulator on every post was quadratic and blocked the
    // event loop for seconds on large orgs), and expand repeating posts only
    // inside [startDate, endDate] instead of from their first publish date.
    const rangeStart = dayjs.utc(startDate);
    const rangeEnd = dayjs.utc(endDate);
    const result: any[] = [];

    for (const row of list) {
      const post = {
        ...row,
        // the stored error stays on the row after a retry succeeds
        error:
          row.state === 'ERROR'
            ? this.curatedError(row.error, row.integration)
            : null,
      };
      if (!post.intervalInDays || post.intervalInDays < 1) {
        result.push(post);
        continue;
      }

      const firstDate = dayjs.utc(post.publishDate);
      let occurrence = firstDate;
      if (rangeStart.isAfter(firstDate)) {
        const skip = Math.ceil(
          rangeStart.diff(firstDate, 'day', true) / post.intervalInDays
        );
        occurrence = firstDate.add(skip * post.intervalInDays, 'day');
      }

      while (!occurrence.isAfter(rangeEnd)) {
        result.push({
          ...post,
          publishDate: occurrence.toDate(),
          actualDate: post.publishDate,
        });
        occurrence = occurrence.add(post.intervalInDays, 'day');
      }
    }

    return result;
  }

  async getPostsList(
    orgId: string,
    query: GetPostsListDto,
    allowedIntegrationIds?: string[]
  ) {
    const page = query.page || 0;
    const limit = query.limit || 20;
    const skip = page * limit;

    const stateFilter = query.state || 'all';
    const stateAndDate =
      stateFilter === 'scheduled'
        ? {
            state: State.QUEUE,
          }
        : stateFilter === 'draft'
        ? { state: State.DRAFT }
        : stateFilter === 'published'
        ? { state: State.PUBLISHED }
        : {
            state: {
              in: [State.QUEUE, State.DRAFT, State.PUBLISHED, State.ERROR],
            },
          };

    const orderDirection: 'asc' | 'desc' =
      stateFilter === 'published' ? 'desc' : 'asc';

    const where = {
      AND: [
        {
          OR: [
            {
              organizationId: orgId,
            },
          ],
        },
      ],
      ...stateAndDate,
      ...integrationScope(allowedIntegrationIds),
      // Published posts were already posted (publishDate in the past), so fetch
      // all of them; everything else stays upcoming. Ordering handles the rest.
      ...(stateFilter === 'published'
        ? {}
        : { publishDate: { gte: dayjs.utc().toDate() } }),
      deletedAt: null as Date | null,
      parentPostId: null as string | null,
      intervalInDays: null as number | null,

      integration: {
        deletedAt: null as any,
        organizationId: orgId,
        ...(query.customer
          ? {
              customerId: query.customer,
            }
          : {}),
        ...(query.integrations
          ? {
              id: { in: query.integrations },
            }
          : {}),
      },
    };

    const [posts, total] = await Promise.all([
      this._post.model.post.findMany({
        where,
        skip,
        take: limit,
        orderBy: {
          publishDate: orderDirection,
        },
        select: {
          id: true,
          content: true,
          publishDate: true,
          releaseURL: true,
          releaseId: true,
          state: true,
          intervalInDays: true,
          group: true,
          creationMethod: true,
          tags: {
            where: {
              tag: {
                deletedAt: null,
              },
            },
            select: {
              tag: true,
            },
          },
          integration: {
            select: {
              id: true,
              providerIdentifier: true,
              name: true,
              picture: true,
            },
          },
        },
      }),
      this._post.model.post.count({ where }),
    ]);

    return {
      posts,
      total,
      page,
      limit,
      hasMore: skip + posts.length < total,
    };
  }

  async searchPosts(orgId: string, query: SearchPostsDto) {
    const limit = 20;
    const batch = 100;
    const rounds = 10;
    const keywords = query.keywords.toLowerCase();
    // \ % and _ are pattern characters in the database's contains
    const like = (value: string) => value.replace(/[\\%_]/g, '\\$&');
    const contains = {
      contains: like(query.keywords),
      mode: 'insensitive' as const,
    };
    // the editor stores & < > as HTML entities
    const escaped = query.keywords
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    // drops matches that only hit the HTML markup of the content
    const isMatch = (p: { content?: string | null }) =>
      striptags(p.content || '')
        .replace(/&gt;/gi, '>')
        .replace(/&lt;/gi, '<')
        .replace(/&amp;/gi, '&')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .toLowerCase()
        .includes(keywords);

    const filters = {
      organizationId: orgId,
      deletedAt: null as Date | null,
      ...(query.startDate || query.endDate
        ? {
            publishDate: {
              ...(query.startDate
                ? { gte: dayjs.utc(query.startDate).toDate() }
                : {}),
              ...(query.endDate
                ? { lte: dayjs.utc(query.endDate).toDate() }
                : {}),
            },
          }
        : {}),
      integration: {
        deletedAt: null as any,
        organizationId: orgId,
        ...(query.customer ? { customerId: query.customer } : {}),
        ...(query.integrations ? { id: { in: query.integrations } } : {}),
      },
    };

    // roots and their thread replies share group, integration and, normally,
    // publishDate, so ordering by them keeps the rows of one post together
    const rows = (skip: number) =>
      this._post.model.post.findMany({
        where: {
          ...filters,
          OR: [
            { content: contains },
            ...(escaped !== query.keywords
              ? [{ content: { ...contains, contains: like(escaped) } }]
              : []),
          ],
        },
        orderBy: [
          { publishDate: 'desc' },
          { group: 'asc' },
          { integrationId: 'asc' },
          { id: 'asc' },
        ],
        skip,
        take: batch,
        select: {
          group: true,
          integrationId: true,
          content: true,
        },
      });

    const keys: { group: string; integrationId: string }[] = [];
    const seen = new Set<string>();
    let lastKey = '';
    let cursor = query.cursor || 0;
    let hasMore = true;
    let done = false;
    for (let round = 0; round < rounds && !done; round++) {
      const batchRows = await rows(cursor);
      for (const row of batchRows) {
        const key = `${row.group}:${row.integrationId}`;
        if (keys.length === limit && key !== lastKey) {
          done = true;
          break;
        }
        cursor++;
        if (!seen.has(key) && isMatch(row)) {
          seen.add(key);
          lastKey = key;
          keys.push({ group: row.group, integrationId: row.integrationId! });
        }
      }
      if (!done && batchRows.length < batch) {
        hasMore = false;
        done = true;
      }
    }

    const roots = keys.length
      ? await this._post.model.post.findMany({
          where: {
            organizationId: orgId,
            deletedAt: null,
            parentPostId: null,
            OR: keys,
          },
          select: {
            id: true,
            content: true,
            publishDate: true,
            releaseURL: true,
            releaseId: true,
            state: true,
            intervalInDays: true,
            group: true,
            integrationId: true,
            creationMethod: true,
            tags: {
              where: {
                tag: {
                  deletedAt: null,
                },
              },
              select: {
                tag: true,
              },
            },
            integration: {
              select: {
                id: true,
                providerIdentifier: true,
                name: true,
                picture: true,
              },
            },
          },
        })
      : [];

    const posts = keys
      .map((k) =>
        roots.find(
          (p) => p.group === k.group && p.integrationId === k.integrationId
        )
      )
      .filter((p) => p);

    return { posts, hasMore, cursor };
  }

  async deletePost(
    orgId: string,
    group: string,
    allowedIntegrationIds?: string[]
  ) {
    await this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        group,
        ...integrationScope(allowedIntegrationIds),
      },
      data: {
        deletedAt: new Date(),
      },
    });

    return this._post.model.post.findFirst({
      where: {
        organizationId: orgId,
        group,
        ...integrationScope(allowedIntegrationIds),
        parentPostId: null,
      },
      select: {
        id: true,
      },
    });
  }

  async getPostsByGroup(orgId: string, group: string) {
    const posts = await this._post.model.post.findMany({
      where: {
        group,
        ...(orgId ? { organizationId: orgId } : {}),
        deletedAt: null,
      },
      include: {
        integration: true,
        tags: {
          where: {
            tag: {
              deletedAt: null,
            },
          },
          select: {
            tag: true,
          },
        },
      },
    });

    return Promise.all(posts.map((p) => this.decryptIntegration(p)));
  }

  // the posts of the other channels in the batch, without the given group
  getPostsByBatch(orgId: string, batchId: string, exceptGroup: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        batchId,
        group: {
          not: exceptGroup,
        },
        deletedAt: null,
        integration: {
          deletedAt: null,
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  async getPost(
    id: string,
    includeIntegration = false,
    orgId?: string,
    isFirst?: boolean,
    allowedIntegrationIds?: string[]
  ) {
    const post = await this._post.model.post.findUnique({
      where: {
        id,
        ...integrationScope(allowedIntegrationIds),
        ...(orgId ? { organizationId: orgId } : {}),
        deletedAt: null,
      },
      include: {
        ...(includeIntegration
          ? {
              integration: true,
              tags: {
                where: {
                  tag: {
                    deletedAt: null,
                  },
                },
                select: {
                  tag: true,
                },
              },
            }
          : {}),
        childrenPost: {
          where: {
            ...(orgId ? { organizationId: orgId } : {}),
            ...integrationScope(allowedIntegrationIds),
            deletedAt: null,
          },
        },
      },
    });

    return this.decryptIntegration(post);
  }

  updatePost(id: string, postId: string, releaseURL: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        state: 'PUBLISHED',
        releaseURL,
        releaseId: postId,
        publishedAt: new Date(),
      },
    });
  }

  async channelHasOtherNote(id: string) {
    const post = await this._post.model.post.findUnique({
      where: {
        id,
      },
      select: {
        integrationId: true,
      },
    });

    if (!post?.integrationId) {
      return false;
    }

    return !!(await this._post.model.post.findFirst({
      where: {
        integrationId: post.integrationId,
        id: {
          not: id,
        },
        note: {
          not: null,
        },
        deletedAt: null,
      },
      select: {
        id: true,
      },
    }));
  }

  setNote(id: string, note: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        note,
      },
      select: {
        id: true,
      },
    });
  }

  async updatePublishedReleaseIfMatching(
    id: string,
    expectedReleaseId: string,
    releaseId: string,
    releaseURL: string,
    publication?: Pick<
      Post,
      'organizationId' | 'integrationId' | 'releaseURL' | 'publishedAt'
    >
  ): Promise<boolean> {
    const result = await this._post.model.post.updateMany({
      where: {
        ...publication,
        id,
        releaseId: expectedReleaseId,
        state: 'PUBLISHED',
        deletedAt: null,
      },
      data: {
        releaseId,
        releaseURL,
      },
    });

    return result.count > 0;
  }

  updateReleaseId(
    id: string,
    orgId: string,
    releaseId: string,
    releaseURL?: string
  ) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
        releaseId: 'missing',
      },
      data: {
        releaseId: String(releaseId),
        ...(releaseURL ? { releaseURL } : {}),
      },
    });
  }

  updateResolvedRelease(
    id: string,
    orgId: string,
    releaseId: string,
    releaseURL: string
  ) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
      },
      data: {
        releaseId,
        releaseURL,
      },
    });
  }

  async changeState(id: string, state: State, err?: any, body?: any) {
    const update = await this._post.model.post.update({
      where: {
        id,
      },
      data: {
        state,
        ...(err
          ? { error: typeof err === 'string' ? err : JSON.stringify(err) }
          : {}),
      },
      include: {
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
      },
    });

    if (state === 'ERROR' && err && body) {
      try {
        await this._errors.model.errors.create({
          data: {
            message: typeof err === 'string' ? err : JSON.stringify(err),
            organizationId: update.organizationId,
            platform: update.integration.providerIdentifier,
            postId: update.id,
            body: typeof body === 'string' ? body : JSON.stringify(body),
          },
        });
      } catch (err) {}
    }

    return update;
  }

  private formatErrorForStorage(err: unknown): string {
    if (typeof err === 'string') {
      return err;
    }

    if (err instanceof Error) {
      const cause = (err as { cause?: unknown }).cause;
      const causeRecord =
        cause && typeof cause === 'object'
          ? (cause as { type?: unknown; message?: unknown })
          : undefined;
      const causeType =
        typeof causeRecord?.type === 'string' ? causeRecord.type : undefined;
      const causeMessage =
        cause instanceof Error
          ? cause.message
          : typeof causeRecord?.message === 'string'
          ? causeRecord.message
          : undefined;

      if (causeMessage && causeMessage !== err.message) {
        return causeType
          ? `${err.message} (${causeType}: ${causeMessage})`
          : `${err.message}: ${causeMessage}`;
      }

      if (err.message) {
        return err.message;
      }
    }

    try {
      const serialized = JSON.stringify(err);
      if (serialized && serialized !== '{}') {
        return serialized;
      }
    } catch {
      // fall through to String(err)
    }

    return String(err);
  }

  async recordPostError(id: string, err?: any, body?: any) {
    if (!err) {
      return;
    }

    try {
      const post = await this._post.model.post.findUnique({
        where: { id },
        select: {
          id: true,
          organizationId: true,
          integration: {
            select: {
              providerIdentifier: true,
            },
          },
        },
      });

      if (!post || !post.integration) {
        return;
      }

      await this._errors.model.errors.create({
        data: {
          message: this.formatErrorForStorage(err),
          organizationId: post.organizationId,
          platform: post.integration.providerIdentifier,
          postId: post.id,
          body:
            body === undefined
              ? ''
              : typeof body === 'string'
              ? body
              : JSON.stringify(body),
        },
      });
    } catch (recordErr) {
      console.error(
        `Failed to record intermediate post error for post ${id}:`,
        recordErr
      );
    }
  }

  getErrorsByPostIds(postIds: string[]) {
    return this._errors.model.errors.findMany({
      where: {
        postId: { in: postIds },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async changeDate(
    orgId: string,
    id: string,
    date: string,
    previous: Pick<Post, 'state' | 'publishDate' | 'updatedAt'>,
    action: 'schedule' | 'update' = 'schedule',
    allowedIntegrationIds?: string[],
    replaceTimer?: (deadline: number) => Promise<void>
  ) {
    const update = {
      where: {
        organizationId: orgId,
        id,
        deletedAt: null,
        // A publication or another edit may have won since we read the row.
        state: previous.state,
        publishDate: previous.publishDate,
        updatedAt: previous.updatedAt,
        ...integrationScope(allowedIntegrationIds),
      },
      data: {
        publishDate: dayjs(date).toDate(),
        // schedule: set state to QUEUE (or DRAFT if it was a draft)
        // update: don't change the state
        ...(action === 'schedule'
          ? {
              state: previous.state === 'DRAFT' ? State.DRAFT : State.QUEUE,
              releaseId: null,
              releaseURL: null,
              note: null,
            }
          : {}),
      },
    };
    if (!replaceTimer) {
      return this._post.model.post.update(update);
    }

    // A concurrent edit must never see a tentative future date and use it
    // to terminate a publication that is already due. Bound the Temporal
    // start RPC inside the row lock. Listing and cleanup happen outside.
    return this._post.model.$transaction(
      async (tx) => {
        const deadline = Date.now() + 5000;
        const moved = await tx.post.update(update);
        await replaceTimer(deadline);
        return moved;
      },
      { timeout: 10000 }
    );
  }

  async waitForScheduleChange(orgId: string, id: string) {
    // Plain reads see the old date during a move. Both the replacement's
    // first read and the original timer's wake-up must wait for its outcome.
    await this._post.model.$queryRaw`
      SELECT id FROM "Post"
      WHERE id = ${id} AND "organizationId" = ${orgId}
      FOR SHARE
    `;
  }

  countPostsFromDay(orgId: string, date: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: date,
        },
        OR: [
          {
            deletedAt: null,
            state: {
              in: ['QUEUE'],
            },
          },
          {
            state: 'PUBLISHED',
          },
        ],
      },
    });
  }

  countPostsOutsideScope(
    orgId: string,
    ids: string[],
    group?: string,
    allowedIntegrationIds?: string[]
  ) {
    if (!ids.length && !(group && allowedIntegrationIds?.length)) {
      return 0;
    }

    // New client-generated IDs are allowed. Existing IDs must belong to this
    // organization, and a group sweep must never touch a different channel
    // outside the caller's scope.
    return this._post.model.post.count({
      where: {
        OR: [
          { id: { in: ids }, organizationId: { not: orgId } },
          ...(allowedIntegrationIds?.length
            ? [
                {
                  organizationId: orgId,
                  integrationId: { notIn: allowedIntegrationIds },
                  OR: [
                    { id: { in: ids } },
                    ...(group ? [{ group, deletedAt: null }] : []),
                  ],
                },
              ]
            : []),
        ],
      },
    });
  }

  async createOrUpdatePost(
    state: 'draft' | 'schedule' | 'now' | 'update',
    orgId: string,
    date: string,
    body: PostBody,
    tags: { value: string; label: string }[],
    creationMethod: CreationMethod,
    inter?: number,
    // Keep the existing group instead of rotating it, so open clients
    // (calendar) holding the group stay valid. Used by out-of-band updates
    // (agent / MCP / public API); the dashboard keeps the rotate-and-sweep.
    keepGroup = false,
    // Shared by the posts saved together for several channels, so opening one
    // of them in the editor brings the others.
    batchId?: string,
    allowedIntegrationIds?: string[]
  ) {
    const posts: Post[] = [];
    const uuid = uuidv4();
    const group = keepGroup && body.group ? body.group : uuid;
    const publishDate = dayjs(date).toDate();

    // an edited post stays in the batch it was created in, even when it is
    // saved on its own or with a group that was rotated since
    const ids = body.value.map((value) => value.id).filter(Boolean);
    const existingBatchId =
      body.group || ids.length
        ? (
            await this._post.model.post.findFirst({
              where: {
                organizationId: orgId,
                ...integrationScope(allowedIntegrationIds),
                deletedAt: null,
                batchId: {
                  not: null,
                },
                OR: [
                  ...(body.group ? [{ group: body.group }] : []),
                  ...(ids.length ? [{ id: { in: ids } }] : []),
                ],
              },
              select: {
                batchId: true,
              },
            })
          )?.batchId
        : undefined;

    for (const value of body.value) {
      // only the first post of the thread is commented on, it carries the
      // automation. Left as it is when the caller doesn't send one.
      const automation =
        !posts.length && body.automationId !== undefined
          ? { automationId: body.automationId || null }
          : {};
      const updateData = (type: 'create' | 'update') => ({
        integration: {
          connect: {
            id: body.integration.id,
            organizationId: orgId,
          },
        },
        ...(posts?.[posts.length - 1]?.id
          ? {
              parentPost: {
                connect: {
                  id: posts[posts.length - 1]?.id,
                },
              },
            }
          : type === 'update'
          ? {
              parentPost: {
                disconnect: true,
              },
            }
          : {}),
        content: value.content,
        delay: value.delay || 0,
        group,
        batchId: existingBatchId || batchId,
        intervalInDays: inter ? +inter : null,
        approvedSubmitForOrder: APPROVED_SUBMIT_FOR_ORDER.NO,
        ...(type === 'create' ? { creationMethod } : {}),
        ...(state === 'update'
          ? {}
          : {
              state:
                state === 'draft' ? ('DRAFT' as const) : ('QUEUE' as const),
            }),
        image: JSON.stringify(value.image),
        settings: JSON.stringify(body.settings),
        ...automation,
        organization: {
          connect: {
            id: orgId,
          },
        },
      });

      posts.push(
        await this._post.model.post.upsert({
          where: {
            id: value.id || uuidv4(),
            organizationId: orgId,
            ...integrationScope(allowedIntegrationIds),
          },
          create: { ...updateData('create'), publishDate },
          update: {
            ...updateData('update'),
            // A details-only edit leaves the running timer untouched. Keep
            // its stored date even if the editor sent a different one.
            ...(state === 'update' ? {} : { publishDate }),
            lastMessage: {
              disconnect: true,
            },
            submittedForOrder: {
              disconnect: true,
            },
          },
        })
      );

      if (posts.length === 1) {
        await this._tagsPosts.model.tagsPosts.deleteMany({
          where: {
            post: {
              id: posts[0].id,
            },
          },
        });

        if (tags.length) {
          const tagsList = await this._tags.model.tags.findMany({
            where: {
              orgId: orgId,
              deletedAt: null,
              name: {
                in: tags.map((tag) => tag.label).filter((f) => f),
              },
            },
          });

          if (tagsList.length) {
            await this._post.model.post.update({
              where: {
                id: posts[posts.length - 1].id,
              },
              data: {
                tags: {
                  createMany: {
                    data: tagsList.map((tag) => ({
                      tagId: tag.id,
                    })),
                  },
                },
              },
            });
          }
        }
      }
    }

    const previousPost = body.group
      ? (
          await this._post.model.post.findFirst({
            where: {
              organizationId: orgId,
              group: body.group,
              ...integrationScope(allowedIntegrationIds),
              deletedAt: null,
              parentPostId: null,
            },
            select: {
              id: true,
            },
          })
        )?.id!
      : undefined;

    if (body.group && !keepGroup) {
      await this._post.model.post.updateMany({
        where: {
          organizationId: orgId,
          ...integrationScope(allowedIntegrationIds),
          group: body.group,
          deletedAt: null,
        },
        data: {
          parentPostId: null,
          deletedAt: new Date(),
        },
      });
    }

    // keepGroup: the updated rows still carry the old group, so sweep only the
    // rows dropped from it (removed comments) by id instead of by group.
    if (body.group && keepGroup) {
      await this._post.model.post.updateMany({
        where: {
          organizationId: orgId,
          ...integrationScope(allowedIntegrationIds),
          group: body.group,
          deletedAt: null,
          id: {
            notIn: posts.map((p) => p.id),
          },
        },
        data: {
          parentPostId: null,
          deletedAt: new Date(),
        },
      });
    }

    return { previousPost, posts };
  }

  async submit(id: string, order: string, buyerOrganizationId: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        submittedForOrderId: order,
        approvedSubmitForOrder: 'WAITING_CONFIRMATION',
        submittedForOrganizationId: buyerOrganizationId,
      },
      select: {
        id: true,
        description: true,
        submittedForOrder: {
          select: {
            messageGroupId: true,
          },
        },
      },
    });
  }

  updateMessage(id: string, messageId: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        lastMessageId: messageId,
      },
    });
  }

  async getPostById(
    id: string,
    org?: string,
    allowedIntegrationIds?: string[]
  ) {
    const post = await this._post.model.post.findUnique({
      where: {
        id,
        ...integrationScope(allowedIntegrationIds),
        ...(org ? { organizationId: org } : {}),
      },
      include: {
        integration: true,
        submittedForOrder: {
          include: {
            posts: {
              where: {
                state: 'PUBLISHED',
                ...integrationScope(allowedIntegrationIds),
              },
            },
            ordersItems: true,
            seller: {
              select: {
                id: true,
                account: true,
              },
            },
          },
        },
      },
    });

    return this.decryptIntegration(post);
  }

  private get postTimelineSelect() {
    return {
      id: true,
      state: true,
      publishDate: true,
      createdAt: true,
      updatedAt: true,
      deletedAt: true,
      releaseId: true,
      releaseURL: true,
      error: true,
      creationMethod: true,
      group: true,
      parentPostId: true,
    } as const;
  }

  getPostTimeline(id: string, org: string, allowedIntegrationIds?: string[]) {
    return this._post.model.post.findFirst({
      where: {
        id,
        organizationId: org,
        ...integrationScope(allowedIntegrationIds),
      },
      select: {
        ...this.postTimelineSelect,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            disabled: true,
            refreshNeeded: true,
            deletedAt: true,
          },
        },
        childrenPost: {
          where: {
            organizationId: org,
            ...integrationScope(allowedIntegrationIds),
          },
          select: this.postTimelineSelect,
          orderBy: { publishDate: 'asc' as const },
        },
        errors: {
          select: {
            id: true,
            platform: true,
            message: true,
            body: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' as const },
        },
      },
    });
  }

  findAllExistingCategories() {
    return this._popularPosts.model.popularPosts.findMany({
      select: {
        category: true,
      },
      distinct: ['category'],
    });
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
      },
      select: {
        topic: true,
      },
      distinct: ['topic'],
    });
  }

  findPopularPosts(category: string, topic?: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
        ...(topic ? { topic } : {}),
      },
      select: {
        content: true,
        hook: true,
      },
    });
  }

  createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._popularPosts.model.popularPosts.create({
      data: {
        category: 'category',
        topic: 'topic',
        content: 'content',
        hook: 'hook',
      },
    });
  }

  async getPostsCountsByDates(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs
  ) {
    const dates = await this._post.model.post.findMany({
      where: {
        deletedAt: null,
        organizationId: orgId,
        publishDate: {
          in: times.map((time) => {
            return date.clone().add(time, 'minutes').toDate();
          }),
        },
      },
    });

    return times.filter(
      (time) =>
        date.clone().add(time, 'minutes').isAfter(dayjs.utc()) &&
        !dates.find((dateFind) => {
          return (
            dayjs
              .utc(dateFind.publishDate)
              .diff(date.clone().startOf('day'), 'minutes') == time
          );
        })
    );
  }

  getCommentsForPosts(postIds: string[]) {
    return this._comments.model.comments.findMany({
      where: {
        postId: {
          in: postIds,
        },
        deletedAt: null,
      },
      include: {
        user: {
          select: {
            name: true,
            lastName: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  getCommentById(id: string) {
    return this._comments.model.comments.findFirst({
      where: {
        id,
        deletedAt: null,
      },
      include: {
        post: {
          select: {
            id: true,
            organizationId: true,
          },
        },
      },
    });
  }

  setCommentResolved(id: string, resolvedAt: Date | null) {
    return this._comments.model.comments.update({
      where: {
        id,
      },
      data: {
        resolvedAt,
      },
    });
  }

  getAnchoredCommentsForPost(postId: string) {
    return this._comments.model.comments.findMany({
      where: {
        postId,
        deletedAt: null,
        anchorStart: {
          not: null,
        },
      },
    });
  }

  detachAnchorsForPost(postId: string, ids: string[]) {
    return this._comments.model.comments.updateMany({
      where: {
        postId,
        id: {
          in: ids,
        },
      },
      data: {
        anchorStart: null,
        anchorEnd: null,
      },
    });
  }

  async getTags(orgId: string) {
    return this._tags.model.tags.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.create({
      data: {
        orgId,
        name: body.name,
        color: body.color,
      },
    });
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.update({
      where: {
        id,
        orgId,
      },
      data: {
        name: body.name,
        color: body.color,
      },
    });
  }

  async deleteTag(id: string, orgId: string) {
    const tag = await this._tags.model.tags.update({
      where: {
        id,
        orgId,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    await this._tagsPosts.model.tagsPosts.deleteMany({
      where: {
        tagId: tag.id,
      },
    });

    return tag;
  }

  createComment(
    orgId: string,
    userId: string | null,
    postId: string,
    content: string,
    extra: {
      displayName?: string;
      parentId?: string;
      anchorStart?: number;
      anchorEnd?: number;
      anchorQuote?: string;
    } = {}
  ) {
    return this._comments.model.comments.create({
      data: {
        organizationId: orgId,
        userId,
        postId,
        content,
        displayName: extra.displayName ?? null,
        parentId: extra.parentId ?? null,
        anchorStart: extra.anchorStart ?? null,
        anchorEnd: extra.anchorEnd ?? null,
        anchorQuote: extra.anchorQuote ?? null,
      },
    });
  }

  async getPostByForWebhookId(
    postId: string,
    integrationId: string,
    orgId: string,
    kind: 'internal' | 'release'
  ) {
    // In older runs "missing" stands for any unresolved upload. Even one
    // remaining match might be a different post after the first one resolves.
    if (
      typeof postId !== 'string' ||
      !postId ||
      (kind === 'release' && postId === 'missing')
    ) {
      return [];
    }
    const select = {
      id: true,
      content: true,
      publishDate: true,
      releaseURL: true,
      state: true,
      integration: {
        select: {
          id: true,
          name: true,
          providerIdentifier: true,
          picture: true,
          type: true,
        },
      },
    };

    const matches = await this._post.model.post.findMany({
      where: {
        ...(kind === 'internal' ? { id: postId } : { releaseId: postId }),
        integrationId,
        organizationId: orgId,
        state: 'PUBLISHED',
        deletedAt: null,
        parentPostId: null,
      },
      take: 2,
      select,
    });
    return matches.length === 1 ? matches : [];
  }

  // The channel's latest published posts that are linked to their post on
  // the platform, newest first
  async getPublishedPostsByIntegration(
    orgId: string,
    integrationId: string,
    since: Date,
    take: number
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        integrationId,
        state: 'PUBLISHED',
        publishDate: {
          gte: since,
        },
        deletedAt: null,
        parentPostId: null,
        releaseId: {
          not: null,
        },
        NOT: {
          releaseId: 'missing',
        },
      },
      orderBy: {
        publishDate: 'desc',
      },
      take,
      select: {
        id: true,
        content: true,
        image: true,
        publishDate: true,
        releaseURL: true,
      },
    });
  }

  async getPostsSince(orgId: string, since: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: new Date(since),
        },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  async getInternalPostsByIds(
    orgId: string,
    ids: string[],
    allowedIntegrationIds?: string[]
  ): Promise<any[]> {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        id: {
          in: ids,
        },
        deletedAt: null,
        parentPostId: null,
        ...(allowedIntegrationIds?.length
          ? {
              integrationId: {
                in: allowedIntegrationIds,
              },
            }
          : {}),
      },
      orderBy: {
        publishDate: 'asc',
      },
      select: {
        id: true,
        state: true,
        publishDate: true,
        content: true,
        integrationId: true,
        releaseURL: true,
        error: true,
        group: true,
        releaseId: true,
      },
    });
  }

  async getInternalPostsByIntegrationWindow(
    orgId: string,
    integrationIds: string[],
    startDate?: Date,
    endDate?: Date,
    states?: State[],
    allowedIntegrationIds?: string[],
    limit?: number
  ): Promise<any[]> {
    const permittedIntegrationIds = allowedIntegrationIds?.length
      ? integrationIds.filter((id) => allowedIntegrationIds.includes(id))
      : integrationIds;

    if (!permittedIntegrationIds.length) {
      return [];
    }

    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        integrationId: {
          in: permittedIntegrationIds,
        },
        deletedAt: null,
        parentPostId: null,
        ...(states?.length
          ? {
              state: {
                in: states,
              },
            }
          : {}),
        ...(startDate || endDate
          ? {
              publishDate: {
                ...(startDate ? { gte: startDate } : {}),
                ...(endDate ? { lte: endDate } : {}),
              },
            }
          : {}),
      },
      orderBy: {
        publishDate: 'asc',
      },
      ...(limit ? { take: limit } : {}),
      select: {
        id: true,
        state: true,
        publishDate: true,
        content: true,
        integrationId: true,
        releaseURL: true,
        error: true,
        group: true,
        releaseId: true,
      },
    });
  }
}
