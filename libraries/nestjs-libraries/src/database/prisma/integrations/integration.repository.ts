import {
  PrismaRepository,
  PrismaTransaction,
} from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import dayjs from 'dayjs';
import { Integration, Prisma } from '@prisma/client';
import {
  DELETED_DATE,
  makeId,
  makeDeleted,
} from '@gitroom/nestjs-libraries/services/make.is';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import { isNonExpiringPageToken } from '@gitroom/nestjs-libraries/integrations/postiz-auth-contract';
import {
  ENCRYPTED_PREFIX,
  EncryptionService,
  integrationEncryptedFields,
} from '@gitroom/nestjs-libraries/services/encryption.service';
import type { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';

@Injectable()
export class IntegrationRepository {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integration: PrismaRepository<'integration'>,
    private _posts: PrismaRepository<'post'>,
    private _plugs: PrismaRepository<'plugs'>,
    private _exisingPlugData: PrismaRepository<'exisingPlugData'>,
    private _customers: PrismaRepository<'customer'>,
    private _mentions: PrismaRepository<'mentions'>,
    private _encryptionService: EncryptionService,
    private _transaction: PrismaTransaction
  ) {}

  private async decryptTokens<T extends Partial<Integration>>(
    integration: T | null
  ) {
    return integration
      ? this._encryptionService.decryptFields(
          integration,
          integrationEncryptedFields
        )
      : integration;
  }

  // The caller sees plaintext, but encryption uses a fresh IV on every write.
  // Compare the plaintext, then include the exact stored values in the write
  // so a concurrent reconnect still wins. A shared login can have several
  // separately encrypted copies of the same token.
  private async guardToken(
    where: Prisma.IntegrationWhereInput,
    expectedToken?: string
  ): Promise<Prisma.IntegrationWhereInput> {
    if (expectedToken === undefined) {
      return where;
    }
    if (!expectedToken || !this._encryptionService.hasProvider()) {
      return { ...where, token: expectedToken };
    }
    const rows = await this._integration.model.integration.findMany({
      where,
      select: { token: true },
    });
    const matching: string[] = [];
    for (const { token } of rows) {
      if ((await this._encryptionService.decrypt(token)) === expectedToken) {
        matching.push(token);
      }
    }
    return { ...where, token: { in: matching } };
  }

  getMentions(platform: string, q: string) {
    return this._mentions.model.mentions.findMany({
      where: {
        platform,
        OR: [
          {
            name: {
              contains: q,
              mode: 'insensitive',
            },
          },
          {
            username: {
              contains: q,
              mode: 'insensitive',
            },
          },
        ],
      },
      orderBy: {
        name: 'asc',
      },
      take: 100,
      select: {
        name: true,
        username: true,
        image: true,
      },
    });
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    if (mentions.length === 0) {
      return [] as any[];
    }
    return this._mentions.model.mentions.createMany({
      data: mentions.map((mention) => ({
        platform,
        name: mention.name,
        username: mention.username,
        image: mention.image,
      })),
      skipDuplicates: true,
    });
  }

  async checkPreviousConnections(org: string, id: string) {
    // Deleted accounts keep their integrations with an md5 hashed
    // rootInternalId, so match both the raw id and its hash to still catch
    // channels that were connected by a deleted account.
    const findIt = await this._integration.model.integration.findMany({
      where: {
        rootInternalId: {
          in: [id, createHash('md5').update(id).digest('hex')],
        },
      },
      select: {
        organizationId: true,
        id: true,
      },
    });

    if (findIt.some((f) => f.organizationId === org)) {
      return false;
    }

    return findIt.length > 0;
  }

  updateProviderSettings(org: string, id: string, settings: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        additionalSettings: settings,
      },
    });
  }

  updateCustomName(org: string, id: string, name: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        customName: name.trim() || null,
      },
    });
  }

  async setTimes(org: string, id: string, times: IntegrationTimeDto) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        postingTimes: JSON.stringify(times.time),
      },
    });
  }

  async getPlug(plugId: string) {
    const plug = await this._plugs.model.plugs.findFirst({
      where: {
        id: plugId,
      },
      include: {
        integration: true,
      },
    });

    return plug
      ? { ...plug, integration: await this.decryptTokens(plug.integration) }
      : plug;
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        integrationId,
        organizationId: orgId,
        activated: true,
      },
      include: {
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
          },
        },
      },
    });
  }

  // another in-between row of the same login, for one more picked page; the
  // tokens are copied as stored (the caller checked that the login still
  // needs a page)
  async copyInBetweenIntegration(
    org: string,
    id: string,
    read?: Pick<
      Integration,
      'internalId' | 'providerIdentifier' | 'token' | 'inBetweenSteps'
    > &
      Partial<Pick<Integration, 'rootInternalId' | 'scopes'>>
  ) {
    const row = await this._integration.model.integration.findFirst({
      where: await this.guardToken(
        {
          id,
          organizationId: org,
          deletedAt: null,
          disabled: false,
          ...(read
            ? {
                providerIdentifier: read.providerIdentifier,
                internalId: read.internalId,
                inBetweenSteps: read.inBetweenSteps,
                rootInternalId: read.rootInternalId,
                scopes: read.scopes,
              }
            : {}),
        },
        read?.token
      ),
      select: {
        internalId: true,
        type: true,
        name: true,
        providerIdentifier: true,
        token: true,
        refreshToken: true,
        tokenExpiration: true,
        profile: true,
        picture: true,
        postingTimes: true,
        rootInternalId: true,
        customInstanceDetails: true,
        additionalSettings: true,
        scopes: true,
        customerId: true,
      },
    });
    if (!row) {
      return null;
    }
    return this._integration.model.integration.create({
      data: {
        ...row,
        internalId: `${row.internalId}_${makeId(10)}`,
        organizationId: org,
        inBetweenSteps: true,
        refreshNeeded: false,
      },
      select: { id: true, internalId: true },
    });
  }

  // a copy whose page could not be saved
  removeInBetweenIntegration(org: string, id: string) {
    return this._integration.model.integration.updateMany({
      where: { id, organizationId: org, inBetweenSteps: true },
      data: { deletedAt: new Date() },
    });
  }

  // `read` is the channel as it was when the page was picked: the page lookup
  // runs in between, and a channel that became another one meanwhile (another
  // provider, another id) must not get the picked page and its token
  async updateIntegration(
    id: string,
    params: Partial<Integration>,
    read?: Pick<Integration, 'providerIdentifier' | 'internalId'> &
      Partial<
        Pick<
          Integration,
          'token' | 'inBetweenSteps' | 'rootInternalId' | 'scopes'
        >
      >
  ) {
    if (!params.organizationId || !params.internalId) {
      return null;
    }
    if (
      params.picture &&
      (params.picture.indexOf(process.env.CLOUDFLARE_BUCKET_URL!) === -1 ||
        params.picture.indexOf(process.env.FRONTEND_URL!) === -1)
    ) {
      // like a connect: a picture that can't be stored never fails the save,
      // the channel keeps the picture it has
      params.picture = await this.storage
        .uploadSimple(params.picture)
        .catch((err) => {
          console.log('Failed to upload profile picture:', params.picture, err);
          return undefined;
        });
    }

    const source = {
      id,
      organizationId: params.organizationId,
      disabled: false,
      deletedAt: null,
      ...(read
        ? {
            providerIdentifier: read.providerIdentifier,
            internalId: read.internalId,
            inBetweenSteps: read.inBetweenSteps,
            rootInternalId: read.rootInternalId,
            scopes: read.scopes,
          }
        : {}),
    };
    const picked = await this._integration.model.integration.findFirst({
      where: source,
      select: {
        internalId: true,
        providerIdentifier: true,
        rootInternalId: true,
        token: true,
        refreshToken: true,
        tokenExpiration: true,
        scopes: true,
      },
    });
    if (
      !picked ||
      (read?.token !== undefined &&
        (await this._encryptionService.decrypt(picked.token)) !== read.token)
    ) {
      return null;
    }
    const stillPicked = {
      ...source,
      internalId: picked.internalId,
      providerIdentifier: picked.providerIdentifier,
      rootInternalId: picked.rootInternalId,
      token: picked.token,
      scopes: picked.scopes,
      // Older pickers could share an ID with an established channel. Never
      // reassign or retire its posts, even if the picker flag is still set.
      ...(picked.internalId !== params.internalId
        ? { posts: { none: {} } }
        : {}),
    };

    // A page that is already a channel must keep its id and scheduled posts.
    // Never transfer a login's credentials to a different provider.
    const target = {
      organizationId: params.organizationId,
      internalId: params.internalId,
      providerIdentifier: picked.providerIdentifier,
      deletedAt: null,
    };
    const existing = await this._integration.model.integration.findFirst({
      where: { ...target, id: { not: id } },
      select: { id: true, token: true, scopes: true },
    });
    const encrypted = await this._encryptionService.encryptFields(
      params,
      integrationEncryptedFields
    );
    const data = {
      ...encrypted,
      ...(existing
        ? {
            // Keep the new login's permissions and stored refresh token, including
            // an explicit null. A non-expiring page must not inherit a login date.
            rootInternalId: picked.rootInternalId,
            refreshToken: picked.refreshToken,
            tokenExpiration:
              params.tokenExpiration === undefined
                ? picked.tokenExpiration
                : params.tokenExpiration,
            scopes: picked.scopes,
          }
        : {}),
      // A disabled existing page stays disabled until explicitly enabled.
      deletedAt: null,
      refreshNeeded: false,
    };

    if (!existing) {
      const { count } = await this._integration.model.integration.updateMany({
        where: stillPicked,
        data,
      });
      return count ? { id, picture: params.picture } : null;
    }

    // Retire the temporary login only if its page can be updated in the same
    // transaction. A concurrent provider change or reconnect invalidates it.
    return this._transaction.model.$transaction(async (tx) => {
      const retired = await tx.integration.updateMany({
        where: stillPicked,
        data: {
          internalId: `deleted_${params.internalId}_${makeId(10)}`,
          deletedAt: new Date(),
        },
      });
      if (!retired.count) {
        return null;
      }

      const saved = await tx.integration.updateMany({
        where: {
          ...target,
          id: existing.id,
          token: existing.token,
          scopes: existing.scopes,
        },
        data,
      });
      if (!saved.count) {
        throw new BadRequestException('Invalid request');
      }
      return { id: existing.id, picture: params.picture };
    });
  }

  // only a channel that still has none saved: a reconnect in the meantime
  // saved the newer ones
  async fillScopes(
    org: string,
    id: string,
    scopes: string[],
    expectedToken?: string
  ) {
    return this._integration.model.integration.updateMany({
      where: await this.guardToken(
        {
          id,
          organizationId: org,
          scopes: null,
          deletedAt: null,
          disabled: false,
          refreshNeeded: false,
          inBetweenSteps: false,
        },
        expectedToken
      ),
      data: {
        scopes: JSON.stringify(scopes),
      },
    });
  }

  async disconnectChannel(
    org: string,
    id: string,
    expectedToken?: string
  ): Promise<boolean> {
    const result = await this._integration.model.integration.updateMany({
      where: await this.guardToken(
        {
          id,
          organizationId: org,
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
        },
        expectedToken
      ),
      data: {
        refreshNeeded: true,
      },
    });
    return result.count > 0;
  }

  async getIntegrationByInternalId(
    org: string,
    internalId: string,
    allowedIds?: string[]
  ) {
    return this.decryptTokens(
      await this._integration.model.integration.findFirst({
        where: {
          organizationId: org,
          internalId,
          deletedAt: null,
          ...(allowedIds?.length ? { id: { in: allowedIds } } : {}),
        },
      })
    );
  }

  // Moves a channel to another provider in place (MIGRATE_PROVIDERS): only the
  // provider and the app-scoped ids change, so the integration id - and with it
  // scheduled posts, settings and customers - survives the migration. The
  // follow-up createOrUpdateIntegration upsert matches the new internalId and
  // stores the fresh tokens.
  async migrateIntegration(
    org: string,
    id: string,
    internalId: string,
    providerIdentifier: string,
    rootInternalId: string
  ) {
    // A soft-deleted channel can still hold the target internalId
    // (deleteChannel keeps it): rename it out of the way like updateIntegration
    // does, otherwise the organizationId_internalId unique constraint rejects
    // the migration. Live channels are rejected by the service before this.
    const existing = await this._integration.model.integration.findUnique({
      where: {
        organizationId_internalId: {
          organizationId: org,
          internalId,
        },
      },
    });

    if (existing && existing.deletedAt) {
      await this._integration.model.integration.update({
        where: {
          id: existing.id,
        },
        data: {
          internalId: `deleted_${internalId}_${makeId(10)}`,
        },
      });
    }

    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        internalId,
        providerIdentifier,
        rootInternalId,
      },
    });
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
          title: string;
          description: string;
          type: 'checkbox' | 'text' | 'textarea';
          value: any;
          regex?: string;
        }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn = 999999999,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    rootInternalId?: string,
    expectedRootInternalId?: string | null,
    expected?: Pick<Integration, 'id' | 'token'>,
    scopes?: string[]
  ) {
    if (expected && (!expected.id || typeof expected.token !== 'string')) {
      throw new BadRequestException('Invalid channel snapshot');
    }
    const expiration = isNonExpiringPageToken(provider, isBetweenSteps)
      ? { tokenExpiration: null }
      : expiresIn
      ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
      : {};
    token = await this._encryptionService.encrypt(token);
    refreshToken = await this._encryptionService.encrypt(refreshToken);
    const postTimes = timezone
      ? {
          postingTimes: JSON.stringify([
            { time: 560 - timezone },
            { time: 850 - timezone },
            { time: 1140 - timezone },
          ]),
        }
      : {};
    // A connect that lands on another provider's channel with the same id
    // replaces it: it starts from its own id as root, and keeps no refresh
    // token of the previous provider's login
    const previous =
      expectedRootInternalId === undefined
        ? await this._integration.model.integration.findFirst({
            where: {
              organizationId: org,
              internalId,
              ...(expected
                ? {
                    id: expected.id,
                    providerIdentifier: provider,
                    deletedAt: null,
                  }
                : {}),
            },
            select: {
              providerIdentifier: true,
              rootInternalId: true,
              refreshToken: true,
            },
          })
        : null;
    const providerChanges =
      !!previous &&
      !!previous.providerIdentifier &&
      previous.providerIdentifier !== provider;
    const movesTo =
      rootInternalId || (providerChanges ? internalId : undefined);

    // Platforms may leave refreshToken out when the stored one is still valid.
    // Never inherit another login's or provider's refresh token. Writing back
    // the read value for the same login also prevents an overlapping reconnect
    // from another admin from leaving their refresh token under this login.
    const ownRefreshToken: { refreshToken?: string } = refreshToken
      ? { refreshToken }
      : providerChanges
      ? { refreshToken: '' }
      : rootInternalId
      ? {
          refreshToken:
            (!!previous &&
              (previous.rootInternalId || internalId) === rootInternalId &&
              previous.refreshToken) ||
            '',
        }
      : {};

    // Credentials and their grants must come from the same connect. A
    // provider that reports none cannot inherit another login's grants.
    // Ordinary token renewals below preserve the existing permissions.
    const grantedScopes = scopes ? JSON.stringify(scopes) : null;
    const update: Prisma.IntegrationUncheckedUpdateInput = {
      ...(additionalSettings
        ? { additionalSettings: JSON.stringify(additionalSettings) }
        : {}),
      ...(customInstanceDetails ? { customInstanceDetails } : {}),
      type: type as any,
      ...(!refresh
        ? {
            inBetweenSteps: isBetweenSteps,
          }
        : {}),
      ...(picture ? { picture } : {}),
      profile: username,
      providerIdentifier: provider,
      token,
      scopes: grantedScopes,
      ...ownRefreshToken,
      ...expiration,
      internalId,
      organizationId: org,
      deletedAt: null,
      refreshNeeded: false,
      // a reconnect can be done with another login: the channel moves to
      // it, otherwise the oneTimeToken copy below would hand the new
      // tokens to every channel of the previous login, in any organization
      ...(movesTo ? { rootInternalId: movesTo } : {}),
    };

    const siblingProviderFilter =
      provider === 'linkedin' || provider === 'linkedin-page'
        ? { startsWith: 'linkedin' }
        : provider;

    const copyToSameLogin = async (
      rootId: string | null,
      except: Prisma.IntegrationWhereInput
    ) => {
      // a channel without a root doesn't say which login it is, falling back
      // to its own id would match other logins' channels that use it as root
      if (!rootId) {
        return;
      }

      await this._integration.model.integration.updateMany({
        where: await this.guardToken(
          {
            NOT: except,
            rootInternalId: rootId,
            // "linkedin" and "linkedin-page" share logins; other platforms stay
            // isolated to their own providerIdentifier.
            providerIdentifier: siblingProviderFilter,
            // a deleted channel must not keep receiving the login's tokens
            deletedAt: null,
            ...(expectedRootInternalId !== undefined
              ? { disabled: false, inBetweenSteps: false, refreshNeeded: false }
              : {}),
          },
          expected?.token
        ),
        data: {
          token,
          ...(expectedRootInternalId === undefined
            ? { scopes: grantedScopes }
            : {}),
          ...(refreshToken ? { refreshToken } : {}),
          refreshNeeded: false,
          ...expiration,
        },
      });
    };

    // A token renewal is only stored while the channel still has the root it
    // was read with. A reconnect in between moved it to another login, whose
    // tokens must not be overwritten, nor copied over with the previous ones.
    // A renewal never brings a deleted channel back.
    if (expectedRootInternalId !== undefined) {
      const where = {
        ...(expected ? { id: expected.id } : {}),
        organizationId: org,
        internalId,
        providerIdentifier: provider,
        rootInternalId: expectedRootInternalId,
        deletedAt: null,
        disabled: false,
        inBetweenSteps: isBetweenSteps,
        refreshNeeded: false,
      };
      const { count } = await this._integration.model.integration.updateMany({
        where: await this.guardToken(where, expected?.token),
        data: {
          token,
          ...(customInstanceDetails ? { customInstanceDetails } : {}),
          ...(refreshToken ? { refreshToken } : {}),
          ...expiration,
        },
      });

      if (!count) {
        return null;
      }
      if (oneTimeToken && !isBetweenSteps) {
        await copyToSameLogin(expectedRootInternalId, {
          organizationId: org,
          internalId,
        });
      }

      return this.decryptTokens(
        await this._integration.model.integration.findFirst({
          where: { ...where, token },
        })
      );
    }

    // A scoped OAuth callback may only reconnect its original row. Do not
    // upsert a replacement or copy the credentials to sibling channels.
    if (expected) {
      const [reconnected] =
        await this._integration.model.integration.updateManyAndReturn({
          where: await this.guardToken(
            {
              id: expected.id,
              organizationId: org,
              internalId,
              providerIdentifier: provider,
              deletedAt: null,
            },
            expected.token
          ),
          data: update,
        });
      if (!reconnected) {
        throw new BadRequestException(
          'The channel changed, please reconnect it again'
        );
      }
      return this.decryptTokens(reconnected);
    }
    const upsert = await this._integration.model.integration.upsert({
      where: {
        organizationId_internalId: {
          internalId,
          organizationId: org,
        },
      },
      create: {
        type: type as any,
        name,
        providerIdentifier: provider,
        token,
        scopes: grantedScopes,
        profile: username,
        ...(picture ? { picture } : {}),
        inBetweenSteps: isBetweenSteps,
        refreshToken,
        ...expiration,
        internalId,
        ...postTimes,
        organizationId: org,
        refreshNeeded: false,
        // a reconnect of a channel the org doesn't have yet belongs to the
        // login, never to the page id that other organizations may share
        rootInternalId: rootInternalId || internalId,
        ...(customInstanceDetails ? { customInstanceDetails } : {}),
        additionalSettings: additionalSettings
          ? JSON.stringify(additionalSettings)
          : '[]',
      },
      update,
    });

    if (oneTimeToken) {
      // the root of the row just written: reading it back in a second query
      // could see a root a concurrent reconnect moved in between
      await copyToSameLogin(upsert.rootInternalId || internalId, {
        id: upsert.id,
      });
    }

    return this.decryptTokens(upsert);
  }

  /**
   * Replaces the tokens only where the old ones are still stored, so it never
   * overwrites a reconnected channel. It keeps a deleted channel deleted and
   * leaves a disabled or half-connected one as it is. With one-time tokens,
   * every channel behind the same login gets the new ones.
   */
  async saveRefreshedTokens(
    integration: Integration,
    oneTimeToken: boolean,
    tokens: Pick<AuthTokenDetails, 'accessToken' | 'refreshToken' | 'expiresIn'>
  ) {
    const { accessToken, refreshToken, expiresIn } = tokens;
    const encryptedAccessToken = await this._encryptionService.encrypt(
      accessToken
    );
    const encryptedRefreshToken = refreshToken
      ? await this._encryptionService.encrypt(refreshToken)
      : undefined;
    const baseWhere: Prisma.IntegrationWhereInput = {
      ...(oneTimeToken && integration.rootInternalId
        ? { rootInternalId: integration.rootInternalId }
        : { id: integration.id }),
      deletedAt: null,
    };
    let where: Prisma.IntegrationWhereInput;
    if (!this._encryptionService.hasProvider()) {
      where = {
        ...baseWhere,
        token: integration.token,
        refreshToken: integration.refreshToken,
      };
    } else {
      const rows = await this._integration.model.integration.findMany({
        where: baseWhere,
        select: { id: true, token: true, refreshToken: true },
      });
      const matchingIds: string[] = [];
      const matchingTokens: string[] = [];
      for (const row of rows) {
        if (
          (await this._encryptionService.decrypt(row.token)) ===
            integration.token &&
          (await this._encryptionService.decrypt(row.refreshToken || '')) ===
            (integration.refreshToken || '')
        ) {
          matchingIds.push(row.id);
          matchingTokens.push(row.token);
        }
      }
      where = {
        ...baseWhere,
        id: { in: matchingIds },
        token: { in: matchingTokens },
      };
    }
    return this._integration.model.integration.updateMany({
      where,
      data: {
        token: encryptedAccessToken,
        // Without a new one, the old one is still valid.
        ...(encryptedRefreshToken
          ? { refreshToken: encryptedRefreshToken }
          : {}),
        tokenExpiration: new Date(
          Date.now() + (expiresIn || 999999999) * 1000
        ),
        // It was only set because the tokens replaced here stopped working.
        refreshNeeded: false,
      },
    });
  }

  async needsToBeRefreshed() {
    const integrations = await this._integration.model.integration.findMany({
      where: {
        tokenExpiration: {
          lte: dayjs().add(1, 'day').toDate(),
        },
        inBetweenSteps: false,
        disabled: false,
        deletedAt: null,
        refreshNeeded: false,
      },
    });

    return Promise.all(integrations.map((p) => this.decryptTokens(p)));
  }

  async setBetweenRefreshSteps(
    id: string,
    expectedToken?: string
  ): Promise<boolean> {
    const result = await this._integration.model.integration.updateMany({
      where: await this.guardToken(
        {
          id,
          inBetweenSteps: false,
          refreshNeeded: false,
          disabled: false,
          deletedAt: null,
        },
        expectedToken
      ),
      data: {
        inBetweenSteps: true,
      },
    });
    return result.count > 0;
  }
  // Only the attempt that flips the flag reports it, so parallel failed
  // refreshes of an already flagged channel do not notify again
  async refreshNeeded(org: string, id: string, expectedToken?: string) {
    return this.disconnectChannel(org, id, expectedToken);
  }

  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
      },
      data: {
        ...(name ? { name } : {}),
        ...(url ? { picture: url } : {}),
      },
    });
  }

  async getIntegrationById(org: string, id: string, allowedIds?: string[]) {
    return this.decryptTokens(
      await this._integration.model.integration.findFirst({
        where: {
          organizationId: org,
          id: allowedIds?.length ? { equals: id, in: allowedIds } : id,
        },
      })
    );
  }

  async getIntegrationForOrder(
    id: string,
    order: string,
    user: string,
    org: string
  ) {
    const integration = await this._posts.model.post.findFirst({
      where: {
        integrationId: id,
        submittedForOrder: {
          id: order,
          messageGroup: {
            OR: [
              { sellerId: user },
              { buyerId: user },
              { buyerOrganizationId: org },
            ],
          },
        },
      },
      select: {
        integration: {
          select: {
            id: true,
            name: true,
            picture: true,
            inBetweenSteps: true,
            providerIdentifier: true,
          },
        },
      },
    });

    return integration?.integration;
  }

  async updateOnCustomerName(org: string, id: string, name: string) {
    const customer = !name
      ? undefined
      : (await this._customers.model.customer.findFirst({
          where: {
            orgId: org,
            name,
          },
        })) ||
        (await this._customers.model.customer.create({
          data: {
            name,
            orgId: org,
          },
        }));

    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        customer: !customer
          ? { disconnect: true }
          : {
              connect: {
                id: customer.id,
              },
            },
      },
    });
  }

  updateIntegrationGroup(org: string, id: string, group: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: !group
        ? {
            customer: {
              disconnect: true,
            },
          }
        : {
            customer: {
              connect: {
                id: group,
                orgId: org,
                deletedAt: null,
              },
            },
          },
    });
  }

  getCustomerByName(orgId: string, name: string) {
    return this._customers.model.customer.findFirst({
      where: {
        orgId,
        name,
        deletedAt: null,
      },
    });
  }

  updateCustomerName(orgId: string, id: string, name: string) {
    return this._customers.model.customer.update({
      where: {
        id,
        orgId,
      },
      data: {
        name,
      },
    });
  }

  customers(orgId: string, allowedIds?: string[]) {
    return this._customers.model.customer.findMany({
      where: {
        orgId,
        deletedAt: null,
        ...(allowedIds?.length
          ? {
              integrations: {
                some: {
                  organizationId: orgId,
                  deletedAt: null,
                  id: { in: allowedIds },
                },
              },
            }
          : {}),
      },
    });
  }

  // Without the tokens: nothing that lists the channels uses them, and a list
  // that never decrypts can never fail on a token (it is also read while a
  // payment webhook changes a subscription)
  getIntegrationsList(org: string, allowedIds?: string[]) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
        ...(allowedIds?.length ? { id: { in: allowedIds } } : {}),
      },
      omit: {
        token: true,
        refreshToken: true,
      },
      include: {
        customer: true,
      },
    });
  }

  async getInternalIntegrationsList(org: string, allowedIds?: string[]) {
    const rows = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
        disabled: false,
        inBetweenSteps: false,
        token: {
          not: '',
        },
        ...(allowedIds?.length ? { id: { in: allowedIds } } : {}),
      },
      orderBy: {
        createdAt: 'desc',
      },
      select: {
        id: true,
        name: true,
        providerIdentifier: true,
        token: true,
        refreshToken: true,
        internalId: true,
        profile: true,
        picture: true,
        disabled: true,
        refreshNeeded: true,
        inBetweenSteps: true,
        tokenExpiration: true,
        updatedAt: true,
        customer: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
    return Promise.all(rows.map((row) => this.decryptTokens(row)));
  }

  async getIntegrationHealthList(org: string, allowedIds?: string[]) {
    const rows = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
        ...(allowedIds?.length ? { id: { in: allowedIds } } : {}),
      },
      orderBy: {
        createdAt: 'desc',
      },
      select: {
        id: true,
        name: true,
        providerIdentifier: true,
        token: true,
        internalId: true,
        profile: true,
        picture: true,
        disabled: true,
        refreshNeeded: true,
        inBetweenSteps: true,
        tokenExpiration: true,
        updatedAt: true,
        customer: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
    return Promise.all(rows.map((row) => this.decryptTokens(row)));
  }

  private async latestPostsFor(
    org: string,
    state: 'PUBLISHED' | 'ERROR',
    field: 'publishDate' | 'updatedAt',
    options: { topLevelOnly: boolean; includeDeleted: boolean },
    groups: { integrationId: string; date: Date | null }[]
  ) {
    const matches = groups.filter((group) => group.date);

    if (!matches.length) {
      return [];
    }

    return this._posts.model.post.findMany({
      where: {
        organizationId: org,
        state,
        ...(options.includeDeleted ? {} : { deletedAt: null }),
        ...(options.topLevelOnly ? { parentPostId: null } : {}),
        OR: matches.map(
          (group) =>
            ({
              integrationId: group.integrationId,
              [field]: group.date,
            } as Prisma.PostWhereInput)
        ),
      },
      orderBy: {
        id: 'asc',
      },
      select: {
        id: true,
        integrationId: true,
        publishDate: true,
        updatedAt: true,
        releaseURL: true,
        error: true,
      },
    });
  }

  private firstPerIntegration<T extends { integrationId: string }>(posts: T[]) {
    const byIntegration = new Map<string, T>();

    for (const post of posts) {
      if (!byIntegration.has(post.integrationId)) {
        byIntegration.set(post.integrationId, post);
      }
    }

    return byIntegration;
  }

  async getChannelHealth(
    org: string,
    includeDeleted = false,
    allowedIds?: string[]
  ) {
    const postScope = allowedIds?.length
      ? { integrationId: { in: allowedIds } }
      : {};
    const [integrations, lastPublished, lastErrored] = await Promise.all([
      this._integration.model.integration.findMany({
        where: {
          organizationId: org,
          ...(includeDeleted ? {} : { deletedAt: null }),
          ...(allowedIds?.length ? { id: { in: allowedIds } } : {}),
        },
        orderBy: {
          createdAt: 'asc',
        },
        select: {
          id: true,
          internalId: true,
          name: true,
          providerIdentifier: true,
          type: true,
          disabled: true,
          refreshNeeded: true,
          inBetweenSteps: true,
          tokenExpiration: true,
          deletedAt: true,
          createdAt: true,
          updatedAt: true,
          customer: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      this._posts.model.post.groupBy({
        by: ['integrationId'],
        where: {
          organizationId: org,
          state: 'PUBLISHED',
          ...postScope,
          ...(includeDeleted ? {} : { deletedAt: null }),
          parentPostId: null,
        },
        _max: { publishDate: true },
      }),
      this._posts.model.post.groupBy({
        by: ['integrationId'],
        where: {
          organizationId: org,
          state: 'ERROR',
          ...postScope,
          ...(includeDeleted ? {} : { deletedAt: null }),
        },
        _max: { updatedAt: true },
      }),
    ]);

    const [publishedPosts, erroredPosts] = await Promise.all([
      this.latestPostsFor(
        org,
        'PUBLISHED',
        'publishDate',
        { topLevelOnly: true, includeDeleted },
        lastPublished.map((group) => ({
          integrationId: group.integrationId,
          date: group._max.publishDate,
        }))
      ),
      this.latestPostsFor(
        org,
        'ERROR',
        'updatedAt',
        { topLevelOnly: false, includeDeleted },
        lastErrored.map((group) => ({
          integrationId: group.integrationId,
          date: group._max.updatedAt,
        }))
      ),
    ]);

    const publishedByIntegration = this.firstPerIntegration(publishedPosts);
    const erroredByIntegration = this.firstPerIntegration(erroredPosts);

    return integrations.map((integration) => {
      const published = publishedByIntegration.get(integration.id);
      const errored = erroredByIntegration.get(integration.id);

      return {
        ...integration,
        tokenExpiration: isNonExpiringPageToken(
          integration.providerIdentifier,
          integration.inBetweenSteps
        )
          ? null
          : integration.tokenExpiration,
        lastPublishedAt: published?.publishDate || null,
        lastPublishedPostId: published?.id || null,
        lastPublishedUrl: published?.releaseURL || null,
        lastErrorAt: errored?.updatedAt || null,
        lastErrorPostId: errored?.id || null,
        lastError: errored?.error || null,
      };
    });
  }

  async disableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: true,
      },
    });
  }

  async enableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: false,
      },
    });
  }

  getPostsForChannel(org: string, id: string, allowedIds?: string[]) {
    return this._posts.model.post.groupBy({
      by: ['group'],
      where: {
        organizationId: org,
        integrationId: allowedIds?.length ? { equals: id, in: allowedIds } : id,
        deletedAt: null,
      },
    });
  }

  // with the picture it had, also when the channel is deleted
  getChannelPicture(org: string, internalId: string) {
    return this._integration.model.integration.findUnique({
      where: {
        organizationId_internalId: { organizationId: org, internalId },
      },
      select: { picture: true, providerIdentifier: true },
    });
  }

  // the channels made from one login can share its picture
  async isPictureInUse(org: string, picture: string) {
    return !!(await this._integration.model.integration.findFirst({
      where: { organizationId: org, picture, deletedAt: null },
      select: { id: true },
    }));
  }

  clearPictureOfDeletedChannels(org: string, picture: string) {
    return this._integration.model.integration.updateMany({
      where: { organizationId: org, picture, deletedAt: { not: null } },
      data: { picture: null },
    });
  }

  deleteChannel(org: string, id: string, allowedIds?: string[]) {
    return this._integration.model.integration.update({
      select: {
        id: true,
        picture: true,
        providerIdentifier: true,
      },
      where: {
        id,
        organizationId: org,
        ...(allowedIds?.length ? { AND: { id: { in: allowedIds } } } : {}),
      },
      data: {
        deletedAt: new Date(),
      },
    });
  }

  // The writes run in the transaction that deletes the account, the channels
  // are as they were before it
  // onlyLeft is for an organization that is already deleted, its deleted
  // channels have a hashed rootInternalId already
  async deleteIntegrationsForAccount(org: string, onlyLeft = false) {
    const hash = (value: string) =>
      createHash('md5').update(value).digest('hex');

    const integrations = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
      },
      select: {
        id: true,
        internalId: true,
        rootInternalId: true,
        deletedAt: true,
        picture: true,
        providerIdentifier: true,
      },
    });
    const internalIds = new Set(integrations.map((p) => p.internalId));
    const left = onlyLeft
      ? integrations.filter((p) => !p.deletedAt)
      : integrations;

    const writes: Prisma.PrismaPromise<unknown>[] = [
      this._posts.model.post.updateMany({
        where: {
          organizationId: org,
          deletedAt: null,
        },
        data: {
          deletedAt: new Date(),
        },
      }),
      // md5 is deterministic, so a hashed rootInternalId can still be matched
      // by checkPreviousConnections when the same channel is connected again
      // from a new account, and the STOPs of a page (AutomationOptOut) by an
      // admin purge. Nothing else can be found by its old value.
      ...left.map((integration) =>
        this._integration.model.integration.update({
          where: {
            id: integration.id,
          },
          data: {
            name: makeDeleted(),
            // unique for the organization: a page that was connected again
            // after the deletion has its md5 already
            internalId: internalIds.has(hash(integration.internalId))
              ? makeDeleted()
              : hash(integration.internalId),
            rootInternalId: integration.rootInternalId
              ? hash(integration.rootInternalId)
              : null,
            token: makeDeleted(),
            refreshToken: null,
            profile: null,
            customInstanceDetails: null,
            picture: null,
            deletedAt: integration.deletedAt || new Date(),
          },
          select: { id: true },
        })
      ),
    ];

    return {
      writes,
      channels: left.map(({ picture, providerIdentifier, internalId }) => ({
        picture,
        providerIdentifier,
        internalId,
      })),
    };
  }

  async overwriteChannelIds(org: string) {
    const integrations = await this._integration.model.integration.findMany({
      where: { organizationId: org },
      select: { id: true, internalId: true, rootInternalId: true },
    });

    return {
      writes: integrations.map(({ id, rootInternalId }) =>
        this._integration.model.integration.update({
          where: { id },
          data: {
            internalId: makeDeleted(),
            rootInternalId: rootInternalId ? makeDeleted() : null,
            updatedAt: DELETED_DATE,
          },
          select: { id: true },
        })
      ),
      // both are the same id for some channels, and the internalId can be
      // random: the first deletions that overwrote it did not keep its md5
      accountIds: integrations.flatMap((p) =>
        p.rootInternalId ? [p.internalId, p.rootInternalId] : [p.internalId]
      ),
    };
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integration.model.integration.updateMany({
      where: {
        organizationId: org,
        internalId: page,
        deletedAt: {
          not: null,
        },
      },
      data: {
        internalId: makeId(10),
      },
    });
  }

  async disableIntegrations(org: string, totalChannels: number) {
    const getChannels = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        disabled: false,
        deletedAt: null,
      },
      take: totalChannels,
      select: {
        id: true,
      },
    });

    for (const channel of getChannels) {
      await this._integration.model.integration.update({
        where: {
          id: channel.id,
        },
        data: {
          disabled: true,
        },
      });
    }
  }

  enableAllIntegrations(org: string) {
    return this._integration.model.integration.updateMany({
      where: {
        organizationId: org,
        disabled: true,
        deletedAt: null,
      },
      data: {
        disabled: false,
      },
    });
  }

  getPlugsByIntegrationId(org: string, id: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        organizationId: org,
        integrationId: id,
      },
    });
  }

  createOrUpdatePlug(org: string, integrationId: string, body: PlugDto) {
    return this._plugs.model.plugs.upsert({
      where: {
        organizationId: org,
        plugFunction_integrationId: {
          integrationId,
          plugFunction: body.func,
        },
      },
      create: {
        integrationId,
        organizationId: org,
        plugFunction: body.func,
        data: JSON.stringify(body.fields),
        activated: true,
      },
      update: {
        data: JSON.stringify(body.fields),
      },
      select: {
        activated: true,
      },
    });
  }

  changePlugActivation(orgId: string, plugId: string, status: boolean) {
    return this._plugs.model.plugs.update({
      where: {
        organizationId: orgId,
        id: plugId,
      },
      data: {
        activated: !!status,
      },
    });
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.findMany({
      where: {
        integrationId,
        methodName,
        value: {
          in: id,
        },
      },
    });
  }

  async saveExisingData(
    methodName: string,
    integrationId: string,
    value: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.createMany({
      data: value.map((p) => ({
        integrationId,
        methodName,
        value: p,
      })),
    });
  }

  // A page of the channels that still have a token stored plain, for the
  // workflow that encrypts the tokens that were stored before the encryption
  getPlainTokens(afterId?: string) {
    return this._integration.model.integration.findMany({
      where: {
        ...(afterId ? { id: { gt: afterId } } : {}),
        OR: [
          {
            AND: [
              { token: { not: '' } },
              { token: { not: { startsWith: ENCRYPTED_PREFIX } } },
            ],
          },
          {
            AND: [
              { refreshToken: { not: '' } },
              { refreshToken: { not: { startsWith: ENCRYPTED_PREFIX } } },
            ],
          },
        ],
      },
      orderBy: {
        id: 'asc',
      },
      take: 500,
      select: {
        id: true,
        token: true,
        refreshToken: true,
        updatedAt: true,
      },
    });
  }

  // Stores the plain tokens of a channel encrypted. They are only stored when
  // they are still the tokens that were read, so a refresh that ran in between
  // is never overwritten, and the update date of the channel is kept.
  async encryptStoredTokens(
    integration: Pick<
      Integration,
      'id' | 'token' | 'refreshToken' | 'updatedAt'
    >
  ) {
    // one of the two can already be encrypted
    const encrypt = async (value: string | null) =>
      !value || this._encryptionService.isEncrypted(value)
        ? value
        : this._encryptionService.encrypt(value);

    const token = (await encrypt(integration.token))!;
    const refreshToken = await encrypt(integration.refreshToken);

    const { count } = await this._integration.model.integration.updateMany({
      where: {
        id: integration.id,
        token: integration.token,
        refreshToken: integration.refreshToken,
      },
      data: {
        token,
        refreshToken,
        updatedAt: integration.updatedAt,
      },
    });

    return count === 1;
  }

  async getPostingTimes(
    orgId: string,
    integrationsId?: string,
    allowedIds?: string[]
  ) {
    const id = allowedIds?.length
      ? {
          ...(integrationsId ? { equals: integrationsId } : {}),
          in: allowedIds,
        }
      : integrationsId;
    return this._integration.model.integration.findMany({
      where: {
        ...(id ? { id } : {}),
        organizationId: orgId,
        disabled: false,
        deletedAt: null,
      },
      select: {
        postingTimes: true,
      },
    });
  }
}
