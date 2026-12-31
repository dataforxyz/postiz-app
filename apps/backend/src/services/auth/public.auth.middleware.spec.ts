jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service',
  () => ({ OAuthService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/api-tokens/api-token.service',
  () => ({ ApiTokenService: class {} })
);
jest.mock('@gitroom/backend/services/auth/auth.middleware', () => ({
  removeAuth: jest.fn(),
}));
jest.mock('@gitroom/nestjs-libraries/sentry/initialize.sentry', () => ({
  setSentryUserContext: jest.fn(),
}));

import { PublicAuthMiddleware } from './public.auth.middleware';
import { SuperAdminGuard } from './super.admin.guard';

describe('Public API authentication', () => {
  const orgs = {
    getOrgById: jest.fn(),
    getOrgByApiKey: jest.fn(),
    getOrgByIdWithSubscription: jest.fn(),
    canUseSuperAdminApi: jest.fn(),
  };
  const oauth = { getOrgByOAuthToken: jest.fn() };
  const tokens = { validateToken: jest.fn() };
  const middleware = new PublicAuthMiddleware(
    orgs as any,
    oauth as any,
    tokens as any
  );
  const adminGuard = new SuperAdminGuard(orgs as any);
  const checkAdmin = (req: any) =>
    adminGuard.canActivate({
      switchToHttp: () => ({ getRequest: () => req }),
    } as any);
  const auth = async (authorization: string) => {
    const req: any = {
      headers: {
        authorization,
        'x-postiz-org': 'target',
        'x-postiz-include-deleted': 'true',
      },
      path: '/public/v1/me',
      method: 'GET',
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    await middleware.use(req, res as any, next);
    return { req, res, next };
  };

  beforeEach(() => {
    jest.resetAllMocks();
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.ENABLE_PUBLIC_SUPER_ADMIN_API;
    orgs.getOrgByApiKey.mockResolvedValue({ id: 'origin' });
    orgs.getOrgById.mockResolvedValue({ id: 'origin' });
    orgs.getOrgByIdWithSubscription.mockResolvedValue({ id: 'target' });
    orgs.canUseSuperAdminApi.mockResolvedValue(true);
  });

  it.each(['legacy', 'Bearer legacy', 'bearer legacy'])(
    'accepts %s without enabling organization overrides',
    async (header) => {
      const { req, next } = await auth(header);
      expect(next).toHaveBeenCalled();
      expect(orgs.getOrgByApiKey).toHaveBeenCalledWith('legacy');
      expect(req.org.id).toBe('origin');
      expect(req.includeDeleted).toBe(false);
      expect(orgs.getOrgByIdWithSubscription).not.toHaveBeenCalled();
      await expect(checkAdmin(req)).rejects.toMatchObject({ status: 404 });
    }
  );

  it.each([{ ids: null }, { ids: ['channel'] }])(
    'binds API tokens to their organization even with the admin API enabled (%j)',
    async ({ ids }) => {
      process.env.ENABLE_PUBLIC_SUPER_ADMIN_API = 'true';
      tokens.validateToken.mockResolvedValue({
        orgId: 'origin',
        permissions: ['read'],
        integrationIds: ids,
      });
      const { req, next } = await auth('Bearer pst_example');
      expect(next).toHaveBeenCalled();
      expect(req.org.id).toBe('origin');
      expect(req.tokenScopes).toEqual({
        permissions: ['read'],
        integrationIds: ids,
      });
      expect(req.includeDeleted).toBe(false);
      await expect(checkAdmin(req)).rejects.toMatchObject({ status: 403 });
      expect(orgs.canUseSuperAdminApi).not.toHaveBeenCalled();
      expect(orgs.getOrgByApiKey).not.toHaveBeenCalled();
    }
  );

  it('keeps the OAuth membership role and refuses organization overrides', async () => {
    process.env.ENABLE_PUBLIC_SUPER_ADMIN_API = 'true';
    oauth.getOrgByOAuthToken.mockResolvedValue({
      organization: { id: 'origin' },
      userId: 'member',
      role: 'USER',
    });
    const { req, next } = await auth('Bearer pos_example');
    expect(next).toHaveBeenCalled();
    expect(req.org).toMatchObject({ id: 'origin', users: [{ role: 'USER' }] });
    expect(req.oauthUserId).toBe('member');
    expect(req.isOAuthApp).toBe(true);
    expect(req.includeDeleted).toBe(false);
    await expect(checkAdmin(req)).rejects.toMatchObject({ status: 403 });
    expect(tokens.validateToken).not.toHaveBeenCalled();
    expect(orgs.canUseSuperAdminApi).not.toHaveBeenCalled();
  });

  it('requires a verified legacy admin key for an enabled override', async () => {
    process.env.ENABLE_PUBLIC_SUPER_ADMIN_API = 'true';
    orgs.canUseSuperAdminApi.mockResolvedValueOnce(false);
    const denied = await auth('legacy');
    expect(denied.res.status).toHaveBeenCalledWith(403);
    expect(denied.next).not.toHaveBeenCalled();
    expect(orgs.getOrgByIdWithSubscription).not.toHaveBeenCalled();

    const { req, next } = await auth('legacy');
    expect(next).toHaveBeenCalled();
    expect(req).toMatchObject({
      org: { id: 'target' },
      authOrgId: 'origin',
      includeDeleted: true,
    });
    await expect(checkAdmin(req)).resolves.toBe(true);
    expect(orgs.canUseSuperAdminApi).toHaveBeenLastCalledWith('origin');
  });

  it('does not tell an authenticated account to replace its key when billing is missing', async () => {
    process.env.STRIPE_SECRET_KEY = 'test';
    const { res, next } = await auth('Bearer legacy');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ msg: 'No subscription found' });
  });

  it.each(['', 'pst_revoked', 'pos_revoked'])(
    'rejects unknown or revoked credentials (%s) with the Juston error contract',
    async (key) => {
      orgs.getOrgByApiKey.mockResolvedValue(null);
      const { res, next } = await auth(key);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ msg: expect.any(String), http_status: 401 })
      );
    }
  );
});
