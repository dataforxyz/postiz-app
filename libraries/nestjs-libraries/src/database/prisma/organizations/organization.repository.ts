import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Role, ShortLinkPreference, SubscriptionTier } from '@prisma/client';
import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { CreateOrgUserDto } from '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto';
import {
  DELETED_DATE,
  makeId,
} from '@gitroom/nestjs-libraries/services/make.is';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';

@Injectable()
export class OrganizationRepository {
  constructor(
    private _organization: PrismaRepository<'organization'>,
    private _userOrg: PrismaRepository<'userOrganization'>,
    private _user: PrismaRepository<'user'>,
    private _oauthAuth: PrismaRepository<'oAuthAuthorization'>
  ) {}

  createMaxUser(id: string, name: string, saasName: string, email: string) {
    return this._organization.model.organization.create({
      select: {
        id: true,
        apiKey: true,
      },
      data: {
        name: name ? `${name}###${id}` : `Unnamed User###${id}`,
        apiKey: AuthService.fixedEncryption(makeSecureId(20)),
        isTrailing: false,
        subscription: {
          create: {
            totalChannels: 1000000,
            subscriptionTier: 'ULTIMATE',
            isLifetime: true,
            period: 'YEARLY',
          },
        },
        users: {
          create: {
            role: Role.SUPERADMIN,
            user: {
              create: {
                activated: true,
                email: email
                  ? email.split('@').join(`+${saasName}@`)
                  : `${saasName}+` + makeId(10) + '@postiz.com',
                name: name ? `${name}###${id}` : `Unnamed User###${id}`,
                providerName: 'LOCAL',
                password: AuthService.hashPassword(makeSecureId(500)),
                timezone: 0,
              },
            },
          },
        },
      },
    });
  }

  getOrgByApiKey(api: string) {
    return this._organization.model.organization.findFirst({
      where: {
        apiKey: api,
        deletedAt: null,
      },
      include: {
        subscription: {
          select: {
            subscriptionTier: true,
            totalChannels: true,
            isLifetime: true,
          },
        },
      },
    });
  }

  getCount() {
    return this._organization.model.organization.count();
  }

  // The org's owner (an invite only ever grants USER or ADMIN), so inviting a
  // super admin into an org can't turn its API key into the super-admin API
  getSuperAdminUser(orgId: string) {
    return this._userOrg.model.userOrganization.findFirst({
      where: {
        organizationId: orgId,
        disabled: false,
        role: Role.SUPERADMIN,
        user: {
          isSuperAdmin: true,
          deletedAt: null,
        },
      },
    });
  }

  getPrivilegedNonSuperAdminUser(orgId: string) {
    return this._userOrg.model.userOrganization.findFirst({
      where: {
        organizationId: orgId,
        disabled: false,
        role: {
          in: [Role.SUPERADMIN, Role.ADMIN],
        },
        user: {
          isSuperAdmin: false,
          deletedAt: null,
        },
      },
    });
  }

  getUserOrg(id: string) {
    return this._userOrg.model.userOrganization.findFirst({
      where: {
        id,
        ...this.impersonationFilter(),
      },
      select: {
        user: true,
        organization: {
          include: {
            users: {
              select: {
                id: true,
                disabled: true,
                role: true,
                userId: true,
              },
            },
            subscription: {
              select: {
                subscriptionTier: true,
                totalChannels: true,
                isLifetime: true,
              },
            },
          },
        },
      },
    });
  }

  private impersonationFilter() {
    return process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION === 'true'
      ? {}
      : { user: { deletedAt: null }, organization: { deletedAt: null } };
  }

  getImpersonateUser(name: string) {
    // the older deleted accounts have a hashed email and name
    const hash = (value: string) =>
      createHash('md5').update(value).digest('hex');

    return this._userOrg.model.userOrganization.findMany({
      where: {
        ...this.impersonationFilter(),
        OR: [
          {
            organizationId: {
              contains: name,
            },
          },
          {
            organization: {
              OR: [
                {
                  paymentId: {
                    equals: name,
                  },
                },
                {
                  subscription: {
                    identifier: {
                      equals: name,
                    },
                  },
                },
                {
                  Integration: {
                    some: {
                      id: name,
                    },
                  },
                },
                {
                  post: {
                    some: {
                      id: name,
                    },
                  },
                },
              ],
            },
          },
          {
            user: {
              OR: [
                {
                  name: {
                    contains: name,
                    mode: 'insensitive',
                  },
                },
                {
                  email: {
                    contains: name,
                    mode: 'insensitive',
                  },
                },
                {
                  id: {
                    contains: name,
                  },
                },
                {
                  deletedAt: { not: null },
                  OR: [
                    {
                      email: {
                        startsWith: `deleted_${hash(
                          name.trim().toLowerCase()
                        )}_`,
                      },
                    },
                    {
                      name: hash(name.trim()),
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      select: {
        id: true,
        role: true,
        disabled: true,
        organization: {
          select: {
            id: true,
            name: true,
            paymentId: true,
            deletedAt: true,
            subscription: {
              select: {
                subscriptionTier: true,
                identifier: true,
                isLifetime: true,
                period: true,
                cancelAt: true,
              },
            },
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            activated: true,
            providerName: true,
            deletedAt: true,
          },
        },
      },
    });
  }

  updateApiKey(orgId: string) {
    return this._organization.model.organization.update({
      where: {
        id: orgId,
      },
      data: {
        apiKey: AuthService.fixedEncryption(makeSecureId(20)),
      },
      select: {
        id: true,
      },
    });
  }

  async getOrgsByUserId(userId: string) {
    return this._organization.model.organization.findMany({
      where: {
        deletedAt: null,
        users: {
          some: {
            userId,
          },
        },
      },
      include: {
        users: {
          where: {
            userId,
          },
          select: {
            disabled: true,
            role: true,
          },
        },
        subscription: {
          select: {
            subscriptionTier: true,
            totalChannels: true,
            isLifetime: true,
            createdAt: true,
          },
        },
      },
    });
  }

  async getOrgById(id: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id,
      },
      include: {
        subscription: {
          select: {
            subscriptionTier: true,
            totalChannels: true,
            isLifetime: true,
          },
        },
      },
    });
  }

  getOrgByIdWithSubscription(id: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id,
      },
      include: {
        subscription: {
          select: {
            subscriptionTier: true,
            totalChannels: true,
            isLifetime: true,
            createdAt: true,
          },
        },
      },
    });
  }

  async getAccountOverview(orgId: string) {
    const [organization, members] = await Promise.all([
      this._organization.model.organization.findUnique({
        where: {
          id: orgId,
        },
        select: {
          id: true,
          name: true,
          createdAt: true,
          deletedAt: true,
          allowTrial: true,
          isTrailing: true,
          subscription: {
            select: {
              subscriptionTier: true,
              period: true,
              identifier: true,
              totalChannels: true,
              isLifetime: true,
              cancelAt: true,
              createdAt: true,
              updatedAt: true,
              deletedAt: true,
            },
          },
        },
      }),
      this._userOrg.model.userOrganization.findMany({
        where: {
          organizationId: orgId,
        },
        orderBy: {
          createdAt: 'asc',
        },
        select: {
          role: true,
          disabled: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              email: true,
              activated: true,
              providerName: true,
              lastOnline: true,
              createdAt: true,
            },
          },
        },
      }),
    ]);

    if (!organization) {
      return null;
    }

    const owner = members.find((member) => member.role === Role.SUPERADMIN);
    const lastOnlineMax = members.reduce<Date | null>(
      (latest, member) =>
        !latest || member.user.lastOnline > latest
          ? member.user.lastOnline
          : latest,
      null
    );

    return {
      organization: {
        id: organization.id,
        name: organization.name,
        createdAt: organization.createdAt,
        deletedAt: organization.deletedAt,
        allowTrial: organization.allowTrial,
        isTrailing: organization.isTrailing,
      },
      subscription: organization.subscription || null,
      owner: owner
        ? {
            ...owner.user,
            role: owner.role,
            memberSince: owner.createdAt,
          }
        : null,
      users: {
        total: members.length,
        activated: members.filter((member) => member.user.activated).length,
        disabled: members.filter((member) => member.disabled).length,
        lastOnlineMax,
      },
    };
  }

  getUsersByEmail(email: string) {
    return this._user.model.user.findMany({
      where: {
        email,
      },
    });
  }

  async addUserToOrg(
    userId: string,
    id: string,
    orgId: string,
    role: 'USER' | 'ADMIN'
  ) {
    const checkIfInviteExists = await this._user.model.user.findFirst({
      where: {
        inviteId: id,
      },
    });

    if (checkIfInviteExists) {
      return false;
    }

    const checkIfMemberExists =
      await this._userOrg.model.userOrganization.findFirst({
        where: {
          userId,
          organizationId: orgId,
        },
      });

    if (checkIfMemberExists) {
      return false;
    }

    const checkForSubscription =
      await this._organization.model.organization.findFirst({
        where: {
          id: orgId,
        },
        select: {
          subscription: true,
        },
      });

    if (
      process.env.STRIPE_PUBLISHABLE_KEY &&
      checkForSubscription?.subscription?.subscriptionTier ===
        SubscriptionTier.STANDARD
    ) {
      return false;
    }

    await this.revokeOAuthAuthorizations(orgId, userId);

    const create = await this._userOrg.model.userOrganization.create({
      data: {
        role,
        userId,
        organizationId: orgId,
      },
    });

    await this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        inviteId: id,
      },
    });

    return create;
  }

  async createOrgAndUser(
    body: Omit<CreateOrgUserDto, 'providerToken'> & { providerId?: string },
    hasEmail: boolean,
    ip: string,
    userAgent: string
  ) {
    return this._organization.model.organization.create({
      data: {
        name: body.company,
        apiKey: AuthService.fixedEncryption(makeSecureId(20)),
        allowTrial: true,
        isTrailing: true,
        users: {
          create: {
            role: Role.SUPERADMIN,
            user: {
              create: {
                activated: body.provider !== 'LOCAL' || !hasEmail,
                email: body.email,
                password: body.password
                  ? AuthService.hashPassword(body.password)
                  : '',
                providerName: body.provider,
                providerId: body.providerId || '',
                timezone: 0,
                ip,
                agent: userAgent,
              },
            },
          },
        },
      },
      select: {
        id: true,
        users: {
          select: {
            user: true,
          },
        },
      },
    });
  }

  getOrgByCustomerId(customerId: string) {
    return this._organization.model.organization.findFirst({
      where: {
        paymentId: customerId,
      },
    });
  }

  async setStreak(organizationId: string, type: 'start' | 'end') {
    try {
      await this._organization.model.organization.update({
        where: {
          id: organizationId,
          ...(type === 'start'
            ? {
                streakSince: null,
              }
            : {}),
        },
        data: {
          ...(type === 'end' ? { streakSince: null } : {}),
          ...(type === 'start' ? { streakSince: new Date() } : {}),
        },
      });
    } catch (err) {}
  }

  async getLastPublishDate(organizationId: string) {
    // Still publishing, or about to: a post scheduled exactly a day after the
    // previous one must not end the streak
    const now = Date.now();
    const grace = 5 * 60 * 1000;
    const lookahead = now + grace;
    const roots = { deletedAt: null, parentPostId: null };
    const [confirmed, scheduled, recurring] = await Promise.all([
      // A delayed post can finish after one scheduled later. Order confirmed
      // publications independently so neither schedule hides the latest one.
      this._organization.model.organization.findUnique({
        where: { id: organizationId },
        select: {
          post: {
            where: { ...roots, state: 'PUBLISHED', publishedAt: { not: null } },
            orderBy: { publishedAt: 'desc' },
            take: 1,
            select: { publishedAt: true },
          },
        },
      }),
      this._organization.model.organization.findUnique({
        where: {
          id: organizationId,
        },
        select: {
          post: {
            where: {
              ...roots,
              intervalInDays: null,
              OR: [
                { state: 'PUBLISHED', publishedAt: null },
                { state: 'QUEUE', publishDate: { lte: new Date(lookahead) } },
              ],
            },
            orderBy: {
              publishDate: 'desc',
            },
            take: 1,
            select: {
              publishDate: true,
            },
          },
        },
      }),
      // Recurring posts keep their first publishDate. Older rows have no
      // confirmation timestamp, so the interval grid is their only history.
      this._organization.model.organization.findUnique({
        where: {
          id: organizationId,
        },
        select: {
          post: {
            where: {
              ...roots,
              intervalInDays: { gt: 0 },
              state: { in: ['PUBLISHED', 'QUEUE'] },
              publishDate: { lte: new Date(lookahead) },
            },
            select: {
              publishDate: true,
              publishedAt: true,
              intervalInDays: true,
            },
          },
        },
      }),
    ]);

    const dates = [
      ...(confirmed?.post || []).map((p) => p.publishedAt.getTime()),
      ...(scheduled?.post || []).map((p) => p.publishDate.getTime()),
      ...(recurring?.post || []).map((p) => {
        const first = p.publishDate.getTime();
        const interval = p.intervalInDays * 24 * 60 * 60 * 1000;
        const occurrence =
          first + Math.floor((lookahead - first) / interval) * interval;
        if (!p.publishedAt) {
          return occurrence;
        }
        // Only anticipate the next repeat near the boundary. Once it is
        // missed, projecting the next day again would keep the streak forever.
        const actual = p.publishedAt.getTime();
        return occurrence >= now - grace &&
          occurrence <= actual + interval + grace
          ? Math.max(actual, occurrence)
          : actual;
      }),
    ];

    // Never in the future, the streak workflow sleeps until a day after it
    return dates.length ? Math.min(Math.max(...dates), Date.now()) : null;
  }

  async getTeam(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id: orgId,
      },
      select: {
        users: {
          select: {
            role: true,
            user: {
              select: {
                email: true,
                id: true,
                sendSuccessEmails: true,
                sendFailureEmails: true,
                sendStreakEmails: true,
              },
            },
          },
        },
      },
    });
  }

  getAllUsersOrgs(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id: orgId,
      },
      select: {
        users: {
          select: {
            user: {
              select: {
                email: true,
                id: true,
                sendSuccessEmails: true,
                sendFailureEmails: true,
                sendInfoEmails: true,
              },
            },
          },
        },
      },
    });
  }

  updateTeamMemberRole(orgId: string, userId: string, role: 'USER' | 'ADMIN') {
    return this._userOrg.model.userOrganization.update({
      where: {
        userId_organizationId: {
          userId,
          organizationId: orgId,
        },
      },
      data: {
        role,
      },
      select: {
        id: true,
      },
    });
  }

  private revokeOAuthAuthorizations(orgId: string, userId: string) {
    return this._oauthAuth.model.oAuthAuthorization.updateMany({
      where: {
        organizationId: orgId,
        userId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
  }

  // The role is overwritten too, the date tells when that already happened
  getDeletedOrgsOfAccount(userId: string) {
    return this._organization.model.organization.findMany({
      where: {
        deletedAt: { not: null },
        users: {
          some: { userId, user: { deletedAt: { not: null } } },
          none: { userId: { not: userId }, role: Role.SUPERADMIN },
        },
        OR: [
          { users: { some: { userId, role: Role.SUPERADMIN } } },
          {
            createdAt: DELETED_DATE,
            users: { none: { userId: { not: userId } } },
          },
        ],
      },
      select: { id: true },
    });
  }

  async deleteTeamMember(orgId: string, userId: string) {
    await this.revokeOAuthAuthorizations(orgId, userId);

    return this._userOrg.model.userOrganization.delete({
      where: {
        userId_organizationId: {
          userId,
          organizationId: orgId,
        },
      },
    });
  }

  disableOrEnableNonSuperAdminUsers(orgId: string, disable: boolean) {
    return this._userOrg.model.userOrganization.updateMany({
      where: {
        organizationId: orgId,
        role: {
          not: Role.SUPERADMIN,
        },
      },
      data: {
        disabled: disable,
      },
    });
  }

  getShortlinkPreference(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id: orgId,
      },
      select: {
        shortlink: true,
      },
    });
  }

  getAutoLinkPreview(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id: orgId,
      },
      select: {
        autoLinkPreview: true,
      },
    });
  }

  updateAutoLinkPreview(orgId: string, autoLinkPreview: boolean) {
    return this._organization.model.organization.update({
      where: {
        id: orgId,
      },
      data: {
        autoLinkPreview,
      },
      select: {
        autoLinkPreview: true,
      },
    });
  }

  updateShortlinkPreference(orgId: string, shortlink: ShortLinkPreference) {
    return this._organization.model.organization.update({
      where: {
        id: orgId,
      },
      data: {
        shortlink,
      },
      select: {
        shortlink: true,
      },
    });
  }

  // ── Instance-admin API helpers ────────────────────────────────────────
  //
  // These methods back the /admin/* surface. Unlike
  // createMaxUser (SaaS reseller path), they do NOT:
  //  - Mangle the email (no `email+saas@domain`)
  //  - Auto-provision an ULTIMATE subscription
  //  - Require an external user id / saasName
  // They behave like a normal sign-up would if one existed as an API,
  // letting operator tooling provision tenants cleanly.

  async adminCreateOrgAndOwner(
    name: string,
    ownerEmail: string,
    ownerPassword?: string
  ) {
    const rawPassword = ownerPassword || makeSecureId(24);
    return this._organization.model.organization.create({
      select: {
        id: true,
        apiKey: true,
        users: {
          select: {
            userId: true,
            role: true,
          },
        },
      },
      data: {
        name,
        apiKey: AuthService.fixedEncryption(makeSecureId(20)),
        isTrailing: false,
        users: {
          create: {
            role: Role.SUPERADMIN,
            user: {
              create: {
                activated: true,
                email: ownerEmail,
                name: ownerEmail.split('@')[0],
                providerName: 'LOCAL',
                password: AuthService.hashPassword(rawPassword),
                timezone: 0,
              },
            },
          },
        },
      },
    });
  }

  async adminListOrgs() {
    return this._organization.model.organization.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        createdAt: true,
        _count: {
          select: {
            users: true,
            Integration: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async adminDeleteOrg(id: string) {
    // Prisma cascade rules handle most dependent rows; any that lack
    // cascade should be explicitly cleared by the caller before this.
    return this._organization.model.organization.delete({
      where: { id },
    });
  }

  async adminUpdateOrg(
    id: string,
    updates: { name?: string; description?: string }
  ) {
    return this._organization.model.organization.update({
      where: { id, deletedAt: null },
      data: updates,
      select: {
        id: true,
        name: true,
        description: true,
        createdAt: true,
      },
    });
  }

  async adminFindOrCreateUser(email: string, password?: string) {
    const existing = await this._user.model.user.findFirst({
      where: { providerName: 'LOCAL', email },
      select: { id: true },
    });
    if (existing) return existing;

    const rawPassword = password || makeSecureId(24);
    return this._user.model.user.create({
      select: { id: true },
      data: {
        activated: true,
        email,
        name: email.split('@')[0],
        providerName: 'LOCAL',
        password: AuthService.hashPassword(rawPassword),
        timezone: 0,
      },
    });
  }

  async adminAddUserToOrg(
    orgId: string,
    userId: string,
    role: 'USER' | 'ADMIN'
  ) {
    // Idempotent: returning the existing membership if already present.
    const existing = await this._userOrg.model.userOrganization.findFirst({
      where: { organizationId: orgId, userId },
    });
    if (existing) return existing;

    await this.revokeOAuthAuthorizations(orgId, userId);
    return this._userOrg.model.userOrganization.create({
      data: {
        userId,
        organizationId: orgId,
        role: role as Role,
        disabled: false,
      },
    });
  }

  async adminRemoveUserFromOrg(orgId: string, userId: string) {
    return this.deleteTeamMember(orgId, userId);
  }

  async adminUpdateUser(
    userId: string,
    updates: { email?: string; role?: Role },
    orgId?: string
  ) {
    // Update the User table fields (email).
    if (updates.email !== undefined) {
      await this._user.model.user.update({
        where: { id: userId },
        data: { email: updates.email },
      });
    }
    // Update role in the membership row (scoped to orgId if provided).
    if (updates.role !== undefined && orgId) {
      await this._userOrg.model.userOrganization.update({
        where: {
          userId_organizationId: { userId, organizationId: orgId },
          organization: { deletedAt: null },
        },
        data: { role: updates.role },
      });
    }
    return this._user.model.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        createdAt: true,
        organizations: {
          select: {
            role: true,
            organizationId: true,
            createdAt: true,
          },
        },
      },
    });
  }

  async adminListOrgUsers(orgId: string) {
    const memberships = await this._userOrg.model.userOrganization.findMany({
      where: { organizationId: orgId },
      select: {
        role: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    return memberships.map((m) => ({
      id: m.user.id,
      email: m.user.email,
      role: m.role as string,
      addedAt: m.createdAt,
    }));
  }
}
