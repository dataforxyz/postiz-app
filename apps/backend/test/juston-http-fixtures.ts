import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';

export const fixture = {
  adminKey: 'juston-http-contract-instance-admin-key',
  callbackApiKey: 'pst_juston-http-fake-callback-api-key',
  orgA: 'juston-http-org-a',
  orgB: 'juston-http-org-b',
  integrationA1: 'juston-http-integration-a1',
  integrationA2: 'juston-http-integration-a2',
  integrationB1: 'juston-http-integration-b1',
  postA: 'juston-http-post-a',
  postAChild: 'juston-http-post-a-child',
  postBeforeWindow: 'juston-http-post-before-window',
  postEndBoundary: 'juston-http-post-end-boundary',
  postAfterWindow: 'juston-http-post-after-window',
  postForeign: 'juston-http-post-foreign',
  postDeleted: 'juston-http-post-deleted',
};

export async function seedJustOnHttpFixtures(prisma: PrismaService) {
  const now = new Date('2025-01-15T00:00:00.000Z');
  for (const [id, name] of [
    [fixture.orgA, 'JustOn Contract A'],
    [fixture.orgB, 'JustOn Contract B'],
  ] as const) {
    await prisma.organization.create({
      data: {
        id,
        name,
        ...(id === fixture.orgA ? { apiKey: fixture.callbackApiKey } : {}),
      },
    });
  }

  const integrations = [
    [
      fixture.integrationA1,
      fixture.orgA,
      'juston-account-a1',
      'canary-secret-A1',
    ],
    [
      fixture.integrationA2,
      fixture.orgA,
      'juston-account-a2',
      'canary-secret-A2',
    ],
    [
      fixture.integrationB1,
      fixture.orgB,
      'juston-account-b1',
      'canary-secret-B1',
    ],
  ] as const;
  for (const [id, organizationId, internalId, secret] of integrations) {
    await prisma.integration.create({
      data: {
        id,
        internalId,
        organizationId,
        name: id,
        providerIdentifier: 'telegram',
        type: 'social',
        token: JSON.stringify({ token: secret }),
      },
    });
  }

  await prisma.post.create({
    data: {
      id: fixture.postA,
      state: 'PUBLISHED',
      publishDate: now,
      organizationId: fixture.orgA,
      integrationId: fixture.integrationA1,
      content: 'contract root post',
      group: 'juston-contract-group-a',
    },
  });
  await prisma.post.create({
    data: {
      id: fixture.postAChild,
      state: 'PUBLISHED',
      publishDate: new Date(now.getTime() + 60_000),
      organizationId: fixture.orgA,
      integrationId: fixture.integrationA1,
      content: 'contract child post',
      group: 'juston-contract-group-a',
      parentPostId: fixture.postA,
    },
  });
  for (const [id, publishDate] of [
    [fixture.postBeforeWindow, new Date('2025-01-14T23:59:59.999Z')],
    [fixture.postEndBoundary, new Date('2025-01-15T00:01:00.000Z')],
    [fixture.postAfterWindow, new Date('2025-01-15T00:01:00.001Z')],
  ] as const) {
    await prisma.post.create({
      data: {
        id,
        state: 'PUBLISHED',
        publishDate,
        organizationId: fixture.orgA,
        integrationId: fixture.integrationA1,
        content: `contract boundary post ${id}`,
        group: `juston-contract-group-${id}`,
      },
    });
  }
  await prisma.post.create({
    data: {
      id: fixture.postForeign,
      state: 'PUBLISHED',
      publishDate: now,
      organizationId: fixture.orgB,
      integrationId: fixture.integrationB1,
      content: 'foreign org canary',
      group: 'juston-contract-group-b',
    },
  });
  await prisma.post.create({
    data: {
      id: fixture.postDeleted,
      state: 'PUBLISHED',
      publishDate: now,
      organizationId: fixture.orgA,
      integrationId: fixture.integrationA2,
      content: 'deleted post canary',
      group: 'juston-contract-deleted',
      deletedAt: now,
    },
  });

  // Interleave an out-of-scope sibling with two pages of authorized roots.
  const failures: Record<number, string> = {
    2: '[unconfirmed] internal transport details',
    3: '[refresh_token] private provider response',
    4: '[bad_body] Please shorten the caption',
    5: '[bad_body] Unknown Error',
    6: 'unmapped diagnostic',
    7: JSON.stringify({
      cause: { type: 'bad_body', failure: { message: 'Legacy rejection' } },
    }),
  };
  await prisma.post.createMany({
    data: Array.from({ length: 102 }, (_, i) => ({
      id: 'contract-page-' + i,
      state: failures[i] ? ('ERROR' as const) : ('DRAFT' as const),
      error: failures[i],
      publishDate: new Date(Date.UTC(2025, 1, 1, 0, i)),
      organizationId: fixture.orgA,
      integrationId: i === 1 ? fixture.integrationA2 : fixture.integrationA1,
      content: 'pagination ' + i,
      group: 'pagination-group-' + i,
      image: JSON.stringify([
        { path: '/fixture-' + i + '.png', alt: 'example' },
      ]),
    })),
  });
}
