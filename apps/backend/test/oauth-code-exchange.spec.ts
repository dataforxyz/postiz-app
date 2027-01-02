import 'reflect-metadata';
import { randomUUID, createHash } from 'crypto';
import { HttpException } from '@nestjs/common';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import {
  PrismaRepository,
  PrismaService,
} from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { OAuthRepository } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.repository';
import { OAuthService } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';

// The test exercises neither media uploads nor provider registration.
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/media/media.service',
  () => ({ MediaService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));

describe('OAuth authorization code consumption with PostgreSQL', () => {
  const prisma = new PrismaService();
  const repository = new OAuthRepository(
    new PrismaRepository(prisma),
    new PrismaRepository(prisma),
    new PrismaRepository(prisma)
  );
  type Dependencies = ConstructorParameters<typeof OAuthService>;
  const service = new OAuthService(
    repository,
    {} as Dependencies[1],
    {} as Dependencies[2]
  );
  const suffix = randomUUID();
  const clientId = `oauth-concurrency-${suffix}`;
  const oldHubspot = process.env.HUBSPOT_OAUTH_CLIENT_ID;
  const oldSecret = process.env.JWT_SECRET;
  const verifier = 'oauth-concurrency-proof-verifier';
  let appId: string;
  let userId: string;
  let organizationId: string;

  beforeAll(async () => {
    if (
      !/^postgresql:\/\/postiz_contract:postiz_contract@127\.0\.0\.1:\d+\/postiz_contract$/.test(
        process.env.DATABASE_URL || ''
      )
    )
      throw new Error('Use the disposable DB runner');
    process.env.JWT_SECRET = 'oauth-concurrency-disposable-secret';
    process.env.HUBSPOT_OAUTH_CLIENT_ID = clientId;
    await prisma.$connect();
    const organization = await prisma.organization.create({
      data: { name: `OAuth concurrency ${suffix}` },
    });
    organizationId = organization.id;
    const user = await prisma.user.create({
      data: {
        email: `${suffix}@oauth.invalid`,
        providerName: 'LOCAL',
        timezone: 0,
      },
    });
    userId = user.id;
    await prisma.userOrganization.create({
      data: { userId, organizationId, role: 'ADMIN' },
    });
    const app = await prisma.oAuthApp.create({
      data: {
        name: 'Public HubSpot fixture',
        clientId,
        // Settings may store a secret, but the configured connector is public.
        clientSecret: AuthService.fixedEncryption('unused-stored-secret'),
        redirectUrl: 'https://oauth.invalid/callback',
      },
    });
    appId = app.id;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (appId) {
      await prisma.oAuthAuthorization.deleteMany({
        where: { oauthAppId: appId },
      });
      await prisma.oAuthSelfHostedAuthorization.deleteMany({
        where: { oauthAppId: appId },
      });
      await prisma.oAuthApp.delete({ where: { id: appId } });
    }
    if (userId && organizationId)
      await prisma.userOrganization.deleteMany({
        where: { userId, organizationId },
      });
    if (userId) await prisma.user.delete({ where: { id: userId } });
    if (organizationId)
      await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.$disconnect();
    if (oldHubspot === undefined) delete process.env.HUBSPOT_OAUTH_CLIENT_ID;
    else process.env.HUBSPOT_OAUTH_CLIENT_ID = oldHubspot;
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
  });

  it.each(['cloud', 'self-hosted'] as const)(
    'redeems a %s code exactly once when both requests read it before either writes',
    async (kind) => {
      const pkce = {
        codeChallenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
        codeChallengeMethod: 'S256',
      };
      const code =
        kind === 'cloud'
          ? await service.createAuthorizationCode(
              appId,
              userId,
              organizationId,
              pkce
            )
          : await service.createSelfHostedAuthorizationCode(
              appId,
              {
                mcpUrl: 'https://instance.invalid/mcp',
                apiKey: 'disposable-instance-key',
              },
              pkce
            );
      const method = kind === 'cloud' ? 'findByCode' : 'findSelfHostedByCode';
      type CodeLookup = (code: string) => Promise<{
        id: string;
        oauthAppId: string;
        codeExpiresAt: Date | null;
        codeChallenge: string | null;
        redirectUri: string | null;
      } | null>;
      const lookups: Record<typeof method, CodeLookup> = repository;
      const original = lookups[method].bind(repository);
      let arrivals = 0;
      let release!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lookup = jest
        .spyOn(lookups, method)
        .mockImplementation(async (encryptedCode) => {
          const row = await original(encryptedCode);
          arrivals++;
          if (arrivals === 2) release();
          await bothRead;
          return row;
        });
      let results: PromiseSettledResult<
        Awaited<ReturnType<OAuthService['exchangeCodeForToken']>>
      >[];
      try {
        results = await Promise.allSettled([
          service.exchangeCodeForToken(code, clientId, undefined, verifier),
          service.exchangeCodeForToken(code, clientId, undefined, verifier),
        ]);
      } finally {
        lookup.mockRestore();
      }
      const successes = results.filter(
        (result) => result.status === 'fulfilled'
      );
      const failures = results.filter((result) => result.status === 'rejected');
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      const rejected = failures[0] as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(HttpException);
      expect(rejected.reason.getStatus()).toBe(400);
      expect(rejected.reason.getResponse()).toEqual({ error: 'invalid_grant' });
      const winner = successes[0] as PromiseFulfilledResult<
        Awaited<ReturnType<OAuthService['exchangeCodeForToken']>>
      >;
      const stored =
        kind === 'cloud'
          ? await prisma.oAuthAuthorization.findFirstOrThrow({
              where: { oauthAppId: appId },
            })
          : await prisma.oAuthSelfHostedAuthorization.findFirstOrThrow({
              where: { oauthAppId: appId },
            });
      expect(stored.authorizationCode).toBeNull();
      expect(stored.accessToken).toBe(
        AuthService.fixedEncryption(winner.value.access_token)
      );
      await expect(
        service.exchangeCodeForToken(code, clientId, undefined, verifier)
      ).rejects.toMatchObject({ status: 400 });
      if (kind === 'cloud') {
        // HubSpot is deliberately public: no client secret, even if Settings stored one.
        await expect(
          service.refreshAccessToken(
            clientId,
            undefined,
            winner.value.access_token
          )
        ).resolves.toMatchObject({ access_token: winner.value.access_token });
      }
    }
  );

  it.each(['workspace', 'membership', 'user', 'app'] as const)(
    'rejects a cloud grant if the %s becomes inactive after the code lookup',
    async (target) => {
      const code = await service.createAuthorizationCode(
        appId,
        userId,
        organizationId
      );
      const setActive = async (active: boolean) => {
        const deletedAt = active ? null : new Date();
        if (target === 'membership') {
          await prisma.userOrganization.update({
            where: { userId_organizationId: { userId, organizationId } },
            data: { disabled: !active },
          });
        } else if (target === 'workspace') {
          await prisma.organization.update({
            where: { id: organizationId },
            data: { deletedAt },
          });
        } else if (target === 'user') {
          await prisma.user.update({
            where: { id: userId },
            data: { deletedAt },
          });
        } else {
          await prisma.oAuthApp.update({
            where: { id: appId },
            data: { deletedAt },
          });
        }
      };
      type Grant = Awaited<ReturnType<OAuthRepository['findByCode']>>;
      const lookups: { findByCode: (code: string) => Promise<Grant> } =
        repository;
      const read = lookups.findByCode.bind(repository);
      const lookup = jest
        .spyOn(lookups, 'findByCode')
        .mockImplementationOnce(async (encryptedCode) => {
          const row = await read(encryptedCode);
          await setActive(false);
          return row;
        });
      try {
        await expect(
          service.exchangeCodeForToken(code, clientId)
        ).rejects.toMatchObject({
          status: 400,
          response: { error: 'invalid_grant' },
        });
        const stored = await prisma.oAuthAuthorization.findFirstOrThrow({
          where: { oauthAppId: appId },
        });
        expect(stored.accessToken).toBeNull();
        expect(stored.authorizationCode).toBe(
          AuthService.fixedEncryption(code)
        );
      } finally {
        lookup.mockRestore();
        await setActive(true);
      }
    }
  );

  it('requires the configured secret and active membership for a static confidential app', async () => {
    delete process.env.HUBSPOT_OAUTH_CLIENT_ID;
    const secret = 'unused-stored-secret';
    const code = await service.createAuthorizationCode(
      appId,
      userId,
      organizationId
    );
    const grant = await service.exchangeCodeForToken(code, clientId, secret);
    const token = grant.access_token;
    await expect(
      service.refreshAccessToken(clientId, undefined, token)
    ).rejects.toMatchObject({
      status: 401,
      response: { error: 'invalid_client' },
    });
    await expect(
      service.refreshAccessToken(clientId, secret, token)
    ).resolves.toMatchObject({
      access_token: token,
      refresh_token: token,
    });
    await prisma.userOrganization.update({
      where: { userId_organizationId: { userId, organizationId } },
      data: { disabled: true },
    });
    await expect(
      service.refreshAccessToken(clientId, secret, token)
    ).rejects.toMatchObject({
      status: 400,
      response: { error: 'invalid_grant' },
    });
  });

  it('distinguishes unregistered clients from dynamic clients without refresh grants', async () => {
    await expect(
      service.refreshAccessToken('another-client', undefined, 'token')
    ).rejects.toMatchObject({
      status: 401,
      response: { error: 'invalid_client' },
    });
    await prisma.oAuthApp.update({
      where: { id: appId },
      data: { dynamic: true },
    });
    await expect(
      service.refreshAccessToken(clientId, undefined, 'token')
    ).rejects.toMatchObject({
      status: 400,
      response: { error: 'unsupported_grant_type' },
    });
  });
});
