import 'reflect-metadata';
import { execFile } from 'child_process';
import { createServer, Server } from 'http';
import { promisify } from 'util';
import {
  Global,
  INestApplication,
  Module,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { PostsRepository } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.repository';
import { DatabaseModule } from '@gitroom/nestjs-libraries/database/prisma/database.module';
import { PublicApiModule } from '@gitroom/backend/public-api/public.api.module';
import { AdminApiModule } from '@gitroom/backend/public-api/routes/v1/admin/admin.module';
import { SubscriptionExceptionFilter } from '@gitroom/backend/services/auth/permissions/subscription.exception';
import { PostValidationExceptionFilter } from '@gitroom/backend/api/routes/posts.validation.exception';
import { HttpExceptionFilter } from '@gitroom/nestjs-libraries/services/exception.filter';
import { TemporalService } from 'nestjs-temporal-core';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { ApiTokenService } from '@gitroom/nestjs-libraries/database/prisma/api-tokens/api-token.service';
import {
  IntegrationManager,
  socialIntegrationList,
} from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { AuthProviderManager } from '@gitroom/backend/services/auth/providers/providers.manager';
import { EnterpriseController } from '@gitroom/backend/api/routes/enterprise.controller';
import { NoAuthIntegrationsController } from '@gitroom/backend/api/routes/no.auth.integrations.controller';
import { PoliciesGuard } from '@gitroom/backend/services/auth/permissions/permissions.guard';
import { fixture, seedJustOnHttpFixtures } from './juston-http-fixtures';

const temporalIntents: Array<{
  name: string;
  workflowId: string;
  args: unknown[];
}> = [];
const execFileAsync = promisify(execFile);

@Global()
@Module({
  providers: [
    {
      provide: TemporalService,
      useValue: {
        client: {
          getRawClient: () => ({
            withDeadline: (_deadline: number, start: () => Promise<void>) =>
              start(),
            workflow: {
              list: async function* () {},
              start: async (
                name: string,
                options: { workflowId: string; args: unknown[] }
              ) => {
                temporalIntents.push({
                  name,
                  workflowId: options.workflowId,
                  args: options.args,
                });
              },
            },
          }),
          getWorkflowHandle: async () => ({
            describe: async () => ({ status: { name: 'RUNNING' } }),
            terminate: async () => undefined,
          }),
        },
      },
    },
    AuthProviderManager,
  ],
  exports: [TemporalService, AuthProviderManager],
})
class JustOnHttpTemporalTestModule {}

describe('JustOn HTTP compatibility harness', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let baseUrl: string;
  let restoreTelegramAuthUrl: () => void;
  let restoreTelegramAuthenticate: () => void;
  let restoreFetch: () => void;
  let fakeProviderServer: Server;
  let fakeProviderUrl: string;
  let fakeOAuthStateSequence = 0;

  beforeAll(async () => {
    if (
      !/^postgresql:\/\/postiz_contract:postiz_contract@127\.0\.0\.1:\d+\/postiz_contract$/.test(
        process.env.DATABASE_URL || ''
      ) ||
      !/^redis:\/\/127\.0\.0\.1:\d+$/.test(process.env.REDIS_URL || '')
    ) {
      throw new Error(
        'The isolated runner must set DATABASE_URL and REDIS_URL before loading Nest modules.'
      );
    }
    process.env.INSTANCE_ADMIN_KEY = fixture.adminKey;
    process.env.STRIPE_SECRET_KEY = '';
    process.env.JWT_SECRET = 'juston-http-fake-callback-signing-secret';
    process.env.POSTIZ_ENTERPRISE_JWT_SECRET =
      'juston-http-fake-callback-signing-secret';

    fakeProviderServer = createServer((request, response) => {
      if (request.url?.startsWith('/authorize')) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ code: 'fake-provider-oauth-code' }));
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      fakeProviderServer.listen(0, '127.0.0.1', resolve)
    );
    const providerAddress = fakeProviderServer.address();
    if (!providerAddress || typeof providerAddress === 'string')
      throw new Error('Fake OAuth provider did not bind a TCP listener');
    fakeProviderUrl = `http://127.0.0.1:${providerAddress.port}/authorize`;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (
        url.startsWith('http://127.0.0.1:') &&
        url.includes('/postiz-callback')
      ) {
        // The production dispatcher correctly rejects loopback. In this
        // harness only, strip that dispatcher and deliver over real HTTP to
        // the disposable JustOn receiver started by the Python test.
        const { dispatcher: _dispatcher, ...safeInit } = init as RequestInit & {
          dispatcher?: unknown;
        };
        if (typeof safeInit.body === 'string') {
          await ioRedis.set(
            'juston-http:callback-body',
            safeInit.body,
            'EX',
            60
          );
        }
        const callbackResponse = await originalFetch(input, safeInit);
        await ioRedis.set(
          'juston-http:callback-response',
          JSON.stringify({
            status: callbackResponse.status,
            body: await callbackResponse.clone().text(),
          }),
          'EX',
          60
        );
        return callbackResponse;
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = originalFetch;
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [EnterpriseController, NoAuthIntegrationsController],
      imports: [
        JustOnHttpTemporalTestModule,
        ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }]),
        DatabaseModule,
        PublicApiModule,
        AdminApiModule,
      ],
      providers: [{ provide: APP_GUARD, useClass: PoliciesGuard }],
    }).compile();
    const integrationManager = moduleRef
      .select(PublicApiModule)
      .get(IntegrationManager);
    const telegramProvider =
      integrationManager.getSocialIntegration('telegram');
    const originalGenerateAuthUrl = telegramProvider.generateAuthUrl;
    telegramProvider.generateAuthUrl = async () => {
      fakeOAuthStateSequence += 1;
      const state =
        fakeOAuthStateSequence === 1
          ? 'juston-http-oauth-state'
          : `juston-http-oauth-state-${fakeOAuthStateSequence}`;
      return {
        codeVerifier:
          fakeOAuthStateSequence === 1
            ? 'juston-http-code-verifier'
            : `juston-http-code-verifier-${fakeOAuthStateSequence}`,
        state,
        url: `${fakeProviderUrl}?state=${state}`,
      };
    };
    const originalAuthenticate = telegramProvider.authenticate;
    telegramProvider.authenticate = async () =>
      ({
        accessToken: 'fake-provider-access-token',
        refreshToken: 'fake-provider-refresh-token',
        expiresIn: 3600,
        id: 'juston-account-a1',
        name: 'JustOn callback canary',
        username: 'juston-callback-canary',
        picture: '',
        additionalSettings: [],
      } as any);
    restoreTelegramAuthUrl = () => {
      telegramProvider.generateAuthUrl = originalGenerateAuthUrl;
    };
    restoreTelegramAuthenticate = () => {
      telegramProvider.authenticate = originalAuthenticate;
    };
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    app.useGlobalFilters(
      new SubscriptionExceptionFilter(),
      new PostValidationExceptionFilter(),
      new HttpExceptionFilter()
    );
    await app.init();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    if (!address || typeof address === 'string')
      throw new Error('Nest did not bind a TCP listener');
    baseUrl = `http://127.0.0.1:${address.port}`;

    await seedJustOnHttpFixtures(prisma);
    const callbackOrg = await prisma.organization.findUnique({
      where: { id: fixture.orgA },
      select: { apiKey: true },
    });
    if (!callbackOrg?.apiKey)
      throw new Error('The seeded callback organization has no API key');
    process.env.POSTIZ_CALLBACK_API_KEY = callbackOrg.apiKey;
    try {
      const { stdout } = await execFileAsync(
        'uv',
        [
          'run',
          '--frozen',
          ...(process.env.JUSTON_HTTP_UV_NO_SYNC === '1' ? ['--no-sync'] : []),
          '--project',
          `${process.env.JUSTON_APP_PATH}`,
          'pytest',
          '-q',
          '-s',
          '--no-cov',
          `${process.env.POSTIZ_REPO_PATH}/scripts/tests/test_juston_http_contract.py`,
        ],
        {
          cwd: process.env.JUSTON_APP_PATH,
          timeout: 240000,
          maxBuffer: 10 * 1024 * 1024,
          env: {
            ...process.env,
            PYTHONPATH: [process.env.JUSTON_APP_PATH, process.env.PYTHONPATH]
              .filter(Boolean)
              .join(':'),
            POSTIZ_URL: baseUrl,
            POSTIZ_INSTANCE_ADMIN_KEY: fixture.adminKey,
          },
        }
      );
      process.stdout.write(stdout);
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      process.stderr.write(
        `JustOn Python contract subprocess failed: ${failure.message}\n`
      );
      const stdout = failure.stdout ? String(failure.stdout) : '';
      const stderr = failure.stderr ? String(failure.stderr) : '';
      if (stdout) process.stdout.write(`--- pytest stdout ---\n${stdout}\n`);
      if (stderr) process.stderr.write(`--- pytest stderr ---\n${stderr}\n`);
      throw failure;
    }
  });

  afterAll(async () => {
    if (restoreTelegramAuthUrl) restoreTelegramAuthUrl();
    if (restoreTelegramAuthenticate) restoreTelegramAuthenticate();
    if (restoreFetch) restoreFetch();
    if (app) await app.close();
    if (fakeProviderServer) {
      await new Promise<void>((resolve) =>
        fakeProviderServer.close(() => resolve())
      );
    }
    if (process.env.REDIS_URL) await ioRedis.quit();
  });

  it('binds the real public and instance-admin route modules on an ephemeral loopback listener', async () => {
    expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(`${baseUrl}/admin/capabilities`, {
      headers: { Authorization: `Bearer ${fixture.adminKey}` },
    });
    expect(response.status).toBe(200);
    const capabilities = await response.json();
    expect(Object.keys(capabilities).sort()).toEqual(
      socialIntegrationList.map((provider) => provider.identifier).sort()
    );
    for (const { identifier } of socialIntegrationList) {
      expect(capabilities[identifier].identifier).toBe(identifier);
    }
  });

  it('persists two scheduled messages, records Temporal intent, and cancels only that group', async () => {
    const rows = await prisma.post.findMany({
      where: { content: { startsWith: 'JustOn contract schedule part ' } },
      orderBy: { content: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.content)).toEqual([
      'JustOn contract schedule part one',
      'JustOn contract schedule part two',
    ]);
    expect(rows[0].parentPostId).toBeNull();
    expect(rows[1].parentPostId).toBe(rows[0].id);
    expect(rows[0].group).toBe(rows[1].group);
    expect(rows.every((row) => row.deletedAt !== null)).toBe(true);
    expect(rows[0].publishDate.toISOString()).toBe('2099-06-01T18:00:00.000Z');
    const starts = temporalIntents.filter(
      (intent) => intent.workflowId === `post_${rows[0].id}`
    );
    expect(starts.map((intent) => intent.name)).toEqual([
      'postWorkflowV113',
      'postWorkflowV113',
    ]);
    expect(
      await prisma.post.findUnique({ where: { id: fixture.postA } })
    ).toMatchObject({ deletedAt: null });
  });

  it.each([true, false])(
    'hides a pending move from other edits and holds the worker until the date is final (commit %s)',
    async (commit) => {
      const repo = app.get(PostsRepository);
      const org = fixture.orgA;
      const original = await prisma.post.create({
        data: {
          organizationId: org,
          integrationId: fixture.integrationA1,
          group: 'calendar-lock',
          publishDate: new Date('2099-01-01T12:00:00Z'),
          content: 'queued original',
        },
      });
      const id = original.id;
      const target = new Date('2099-04-01T12:00:00Z');
      const read = () => prisma.post.findUniqueOrThrow({ where: { id } });
      let worker: Promise<typeof original>;
      const move = repo.changeDate(
        org,
        id,
        target.toISOString(),
        original,
        'update',
        [fixture.integrationA1],
        async () => {
          worker = repo.waitForScheduleChange(org, id).then(read);
          // A second calendar request reads the original date, never the
          // proposed date, even after the first UPDATE has taken the lock.
          expect((await read()).publishDate).toEqual(original.publishDate);
          if (!commit) throw new Error('timer rejected');
        }
      );
      if (commit) {
        await expect(move).resolves.toMatchObject({ publishDate: target });
        const replace = jest.fn();
        await expect(
          repo.changeDate(
            org,
            id,
            '2099-05-01T12:00:00Z',
            original,
            'update',
            [fixture.integrationA1],
            replace
          )
        ).rejects.toMatchObject({ code: 'P2025' });
        expect(replace).not.toHaveBeenCalled();
      } else {
        await expect(move).rejects.toThrow('timer rejected');
      }
      expect((await worker!).publishDate).toEqual(
        commit ? target : original.publishDate
      );
    }
  );

  it('edits just the authorized draft without starting a workflow', async () => {
    const drafts = await prisma.post.findMany({
      where: { id: { in: ['contract-page-0', 'contract-page-1'] } },
      orderBy: { id: 'asc' },
      select: { state: true, publishDate: true },
    });
    expect(drafts).toEqual([
      { state: 'DRAFT', publishDate: new Date('2099-06-01T18:00:00Z') },
      { state: 'DRAFT', publishDate: new Date('2025-02-01T00:01:00Z') },
    ]);
    expect(
      temporalIntents.some((intent) =>
        intent.workflowId.startsWith('post_contract-page-')
      )
    ).toBe(false);
  });

  it('excludes soft-deleted workspaces from admin lists and token issuance', async () => {
    const id = 'juston-http-deleted-org';
    await prisma.organization.create({
      data: { id, name: 'Removed', deletedAt: new Date() },
    });
    const headers = {
      Authorization: `Bearer ${fixture.adminKey}`,
      'Content-Type': 'application/json',
    };
    const list = await fetch(`${baseUrl}/admin/orgs`, { headers });
    expect(list.status).toBe(200);
    const ids = (await list.json()).map((org: { id: string }) => org.id);
    expect(ids).toContain(fixture.orgA);
    expect(ids).not.toContain(id);
    const mint = await fetch(`${baseUrl}/admin/orgs/${id}/api-tokens`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'must not issue' }),
    });
    expect(mint.status).toBe(404);
  });

  it('revokes a minted token through ApiTokenService and rejects it over HTTP', async () => {
    const mintedResponse = await fetch(
      `${baseUrl}/admin/orgs/${fixture.orgA}/api-tokens`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fixture.adminKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'contract revoke me',
          permissions: ['read'],
        }),
      }
    );
    expect(mintedResponse.status).toBe(201);
    const minted = (await mintedResponse.json()) as {
      id: string;
      token: string;
    };
    await app.get(ApiTokenService).revokeToken(fixture.orgA, minted.id);

    const rejected = await fetch(`${baseUrl}/public/v1/integrations`, {
      headers: { Authorization: minted.token },
    });
    expect(rejected.status).toBe(401);
    const body = (await rejected.json()) as Record<string, unknown>;
    expect(body.error_code || body.error_class || body.msg).toBeTruthy();
  });

  it('stores the OAuth refresh provider id separately from its Postiz row id', async () => {
    expect(await ioRedis.get('refresh:juston-http-oauth-state')).toBe(
      'juston-account-a1'
    );
    expect(await ioRedis.get('refresh:juston-http-oauth-state')).not.toBe(
      fixture.integrationA1
    );
    expect(await ioRedis.get('login:juston-http-oauth-state')).toBe(
      'juston-http-code-verifier'
    );
    expect(await ioRedis.get('organization:juston-http-oauth-state')).toBe(
      fixture.orgA
    );
    expect(await ioRedis.get('redirect:juston-http-oauth-state')).toBe(
      'http://127.0.0.1:4567/juston-return?state=caller-state'
    );
    expect(await ioRedis.ttl('login:juston-http-oauth-state')).toBeGreaterThan(
      0
    );
  });

  it('persists OAuth completion on the same row without exposing credentials', async () => {
    const connected = await prisma.integration.findUnique({
      where: { id: fixture.integrationA1 },
    });
    expect(connected).toMatchObject({
      id: fixture.integrationA1,
      internalId: 'juston-account-a1',
      organizationId: fixture.orgA,
    });
    expect(connected?.token).toContain('fake-provider-access-token');
    expect(connected?.refreshToken).toContain('fake-provider-refresh-token');
    expect(
      await prisma.integration.findUnique({
        where: { id: fixture.integrationA2 },
      })
    ).toMatchObject({
      id: fixture.integrationA2,
      internalId: 'juston-account-a2',
    });
  });

  it('stores admin passwords and API credentials as hashes, with integration scopes persisted', async () => {
    const owner = await prisma.user.findFirst({
      where: { email: 'contract-owner@example.invalid' },
    });
    expect(owner?.password).toBeTruthy();
    expect(owner?.password).not.toBe('fixture-only-password');

    const tokens = await prisma.apiToken.findMany({
      where: { organizationId: fixture.orgA },
      include: { scopes: true },
    });
    expect(tokens.length).toBeGreaterThan(0);
    expect(
      tokens.every((token) => /^[a-f0-9]{64}$/.test(token.tokenHash))
    ).toBe(true);
    expect(
      tokens.some((token) =>
        token.scopes.some(
          (scope) => scope.integrationId === fixture.integrationA1
        )
      )
    ).toBe(true);
  });
});
