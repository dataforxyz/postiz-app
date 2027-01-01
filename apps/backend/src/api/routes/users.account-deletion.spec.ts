jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/users/users.service',
  () => ({
    UsersService: class {},
  })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/services/payment/payment.service', () => ({
  PaymentService: class {},
}));
jest.mock('@gitroom/backend/services/auth/auth.service', () => ({
  AuthService: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/track/track.service', () => ({
  TrackService: class {},
}));

import { UsersController } from './users.controller';

describe('UsersController account deletion policy', () => {
  const userService = {
    getDeleteAccountInfo: jest.fn(),
  };
  const authService = {
    cancelBillingAndDeleteAccount: jest.fn(),
    sendDeletionLink: jest.fn(),
    purgeDeletedAccount: jest.fn(),
  };
  let controller: UsersController;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION = 'true';
    controller = new UsersController(
      {} as any,
      {} as any,
      authService as any,
      { canSeeApiKey: async () => false } as any,
      userService as any,
      {} as any
    );
  });

  afterAll(() => {
    delete process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION;
  });

  it('leaves deletion and assisted link generation disabled by default', async () => {
    delete process.env.ENABLE_SELF_SERVICE_ACCOUNT_DELETION;
    const admin = { id: 'admin', isSuperAdmin: true } as any;
    expect(() => controller.getDeleteAccountInfo(admin)).toThrow(
      'Self-service account deletion is disabled'
    );
    await expect(
      controller.deleteAccount(admin, {} as any, {} as any)
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      controller.sendDeletionLink(admin, admin.id, {} as any)
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      controller.purgeDeletedAccount(admin, admin.id, true, {} as any)
    ).rejects.toMatchObject({ status: 404 });
    expect(authService.purgeDeletedAccount).not.toHaveBeenCalled();
    expect(userService.getDeleteAccountInfo).not.toHaveBeenCalled();
    expect(authService.cancelBillingAndDeleteAccount).not.toHaveBeenCalled();
  });

  it.each([
    ['staff', 'member', true, true],
    ['staff', 'another', true, false],
    ['member', 'member', true, false],
    [null, 'member', true, false],
    ['staff', 'member', false, false],
  ] as const)(
    'limits purge to the deleted impersonated target (actor %s, target %s, deleted %s)',
    async (adminId, id, deleted, allowed) => {
      const user = {
        id: 'member',
        isSuperAdmin: true,
        email: 'member@example.org',
        deletedAt: deleted ? new Date() : null,
      } as any;
      const req = {
        cookies: { impersonate: 'membership' },
        headers: {},
      } as any;
      jest
        .spyOn(controller as any, 'getRequestUserId')
        .mockReturnValue(adminId);
      const result = await controller.getSelf(
        user,
        { id: 'org', users: [{ role: 'USER' }] } as any,
        req
      );
      expect(result.canPurgeAccount).toBe(deleted && adminId === 'staff');
      if (deleted) expect(result.canSendDeletionLink).toBe(false);
      const purge = controller.purgeDeletedAccount(user, id, false, req);
      if (allowed) {
        await expect(purge).resolves.toEqual({ success: true });
        expect(authService.purgeDeletedAccount).toHaveBeenCalledWith(
          'member',
          false
        );
      } else {
        await expect(purge).rejects.toMatchObject({ status: 400 });
        expect(authService.purgeDeletedAccount).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['admin', true],
    ['member', false],
    [null, false],
  ] as const)(
    'aligns assisted deletion availability with the verified administrator %s',
    async (adminId, allowed) => {
      const user = {
        id: 'member',
        isSuperAdmin: true,
        email: 'member@example.org',
      } as any;
      const req = { cookies: { impersonate: user.id }, headers: {} } as any;
      jest
        .spyOn(controller as any, 'getRequestUserId')
        .mockReturnValue(adminId);
      const result = await controller.getSelf(
        user,
        { id: 'org', users: [{ role: 'USER' }] } as any,
        req
      );
      expect(result.canSendDeletionLink).toBe(allowed);
      const link = controller.sendDeletionLink(user, user.id, req);
      if (allowed) {
        await link;
        expect(authService.sendDeletionLink).toHaveBeenCalledWith(user);
      } else {
        await expect(link).rejects.toMatchObject({ status: 400 });
        expect(authService.sendDeletionLink).not.toHaveBeenCalled();
      }
    }
  );

  it('keeps ordinary users behind administrator-assisted deletion', () => {
    let error: any;
    try {
      controller.getDeleteAccountInfo({
        id: 'user-1',
        isSuperAdmin: false,
      } as any);
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({
      status: 403,
      response: 'Administrator assistance is required',
    });
    expect(userService.getDeleteAccountInfo).not.toHaveBeenCalled();
  });

  it('does not delete an ordinary user when the self-service route is called', async () => {
    await expect(
      controller.deleteAccount(
        { id: 'user-1', isSuperAdmin: false } as any,
        { cookies: {}, headers: {} } as any,
        {} as any
      )
    ).rejects.toMatchObject({ status: 403 });

    expect(authService.cancelBillingAndDeleteAccount).not.toHaveBeenCalled();
  });
});
