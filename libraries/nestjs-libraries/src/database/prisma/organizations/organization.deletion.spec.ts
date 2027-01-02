jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/media/media.service',
  () => ({
    MediaService: class {},
  })
);
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));
jest.mock('../integrations/integration.repository', () => ({
  IntegrationRepository: class {},
}));
jest.mock('../notifications/notification.service', () => ({
  NotificationService: class {},
}));

import { TypedSearchAttributes } from '@temporalio/common';
import {
  organizationId,
  postId,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { OrganizationDeletionService } from './organization.deletion.service';
import { OrganizationRepository } from './organization.repository';
import { UsersRepository } from '../users/users.repository';
import { UsersService } from '../users/users.service';

describe('Account deletion boundaries', () => {
  const original = process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION;
  beforeEach(() => {
    process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION = 'true';
  });
  afterEach(() => {
    if (original === undefined) {
      delete process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION;
    } else {
      process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION = original;
    }
  });

  it('excludes deleted impersonation targets by default from search and selection', () => {
    const userOrganization = { findFirst: jest.fn(), findMany: jest.fn() };
    const orgs = new OrganizationRepository(
      {} as any,
      { model: { userOrganization } } as any,
      {} as any,
      {} as any
    );
    delete process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION;
    orgs.getImpersonateUser('example');
    orgs.getUserOrg('membership');
    for (const query of [
      userOrganization.findFirst,
      userOrganization.findMany,
    ]) {
      expect(query.mock.calls[0][0].where).toMatchObject({
        user: { deletedAt: null },
        organization: { deletedAt: null },
      });
    }
  });

  it('rejects deletion and purge before any write if disabled or ownership changed', async () => {
    const users = {
      deleteAccount: jest.fn(),
      overwriteDeletedAccount: jest.fn(),
    };
    const orgs = {
      getOrgsByUserId: async () => [
        { id: 'team', users: [{ role: 'SUPERADMIN' }] },
      ],
      getTeam: async () => ({
        users: ['me', 'other'].map((id) => ({
          user: { id },
          role: 'SUPERADMIN',
        })),
      }),
    };
    const service = new UsersService(
      users as any,
      orgs as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    await expect(service.deleteAccount('me', ['team'])).rejects.toMatchObject({
      status: 409,
    });
    delete process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION;
    await expect(service.deleteAccount('me', [])).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.purgeDeletedAccount('me', true)).rejects.toMatchObject(
      { status: 404 }
    );
    expect(users.deleteAccount).not.toHaveBeenCalled();
    expect(users.overwriteDeletedAccount).not.toHaveBeenCalled();
  });

  it('retires the owned API tokens and legacy key in the account transaction', async () => {
    const apiToken = {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'token', organizationId: 'own' }]),
      update: jest.fn().mockReturnValue('retire-token'),
    };
    const organization = { update: jest.fn().mockReturnValue('retire-org') };
    const model = {
      apiToken,
      organization,
      user: { update: jest.fn() },
      userOrganization: { deleteMany: jest.fn() },
      itemUser: { findMany: jest.fn().mockResolvedValue([]) },
      socialMediaAgencyNiche: { findMany: jest.fn().mockResolvedValue([]) },
      comments: { updateMany: jest.fn() },
      oAuthAuthorization: { updateMany: jest.fn() },
      socialMediaAgency: { updateMany: jest.fn() },
      $transaction: jest.fn(),
    };
    const repo = { model } as any;
    const users = new UsersRepository(
      repo,
      repo,
      repo,
      repo,
      repo,
      repo,
      repo,
      repo,
      repo,
      repo
    );
    await users.deleteAccount('u', ['own'], []);
    expect(apiToken.findMany.mock.calls[0][0].where).toEqual({
      organizationId: { in: ['own'] },
    });
    expect(apiToken.update.mock.calls[0][0]).toMatchObject({
      where: { id: 'token', organizationId: 'own' },
      data: {
        tokenHash: expect.stringMatching(/^deleted_/),
        revokedAt: expect.any(Date),
        permissions: [],
      },
    });
    expect(organization.update.mock.calls[0][0]).toMatchObject({
      where: {
        id: 'own',
        deletedAt: null,
        users: {
          some: { userId: 'u', role: 'SUPERADMIN', disabled: false },
          none: { userId: { not: 'u' }, role: 'SUPERADMIN' },
        },
      },
      data: { apiKey: null },
    });
    expect(model.$transaction).toHaveBeenCalledWith(
      expect.arrayContaining(['retire-token', 'retire-org'])
    );
  });

  it('never starts a cleanup for a live workspace or without opt-in', async () => {
    const isDeleted = jest.fn().mockResolvedValue(false);
    const service = new OrganizationDeletionService(
      { isDeleted } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    await expect(service.startWorkflow('own')).rejects.toThrow(
      'is not deleted'
    );
    delete process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION;
    await expect(service.startWorkflow('own')).rejects.toThrow('disabled');
    expect(isDeleted).toHaveBeenCalledTimes(1);
  });

  it('waits for file writers, skips other owners and terminates only the listed run', async () => {
    const run = (type: string, org: string) => ({
      workflowId: type,
      runId: 'original',
      type,
      typedSearchAttributes: new TypedSearchAttributes([
        { key: organizationId, value: org },
        { key: postId, value: 'post' },
      ]),
    });
    const terminate = jest.fn();
    const getHandle = jest.fn(() => ({
      describe: async () => ({ raw: {} }),
      terminate,
    }));
    const workflow = {
      getHandle,
      list: jest
        .fn()
        .mockReturnValueOnce([
          run('processMediaWorkflow', 'own'),
          run('deleteOrganizationWorkflow', 'own'),
          run('postWorkflowV113', 'own'),
        ])
        .mockReturnValueOnce([run('postWorkflowV113', 'other')]),
    };
    const service = new OrganizationDeletionService(
      {
        isDeleted: async () => true,
        getRecurringPosts: async () => [{ id: 'post' }],
      } as any,
      { client: { getRawClient: () => ({ workflow }) } } as any,
      {} as any,
      {} as any,
      {} as any
    );
    await expect(service.stopWorkflows('own')).resolves.toBe(1);
    expect(getHandle).toHaveBeenCalledWith('postWorkflowV113', 'original');
    expect(terminate).toHaveBeenCalledTimes(1);
  });
});
