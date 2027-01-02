import { OrganizationRepository } from './organization.repository';

describe('OrganizationRepository.getLastPublishDate', () => {
  const now = new Date('2026-12-31T11:00:00Z');
  const findUnique = jest.fn();
  const repository = new OrganizationRepository(
    { model: { organization: { findUnique } } } as any,
    {} as any,
    {} as any,
    {} as any
  );

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
    findUnique.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('uses the latest actual confirmation even when another post was scheduled later', async () => {
    const publishedAt = new Date('2026-12-30T15:00:00Z');
    findUnique
      .mockResolvedValueOnce({ post: [{ publishedAt }] })
      .mockResolvedValueOnce({
        post: [{ publishDate: new Date('2026-12-30T13:00:00Z') }],
      })
      .mockResolvedValueOnce({ post: [] });

    expect(await repository.getLastPublishDate('org')).toBe(
      publishedAt.getTime()
    );
    const [{ select }, scheduled] = findUnique.mock.calls.map(([args]) => args);
    expect(select.post).toMatchObject({
      where: { state: 'PUBLISHED', publishedAt: { not: null } },
      orderBy: { publishedAt: 'desc' },
      take: 1,
    });
    expect(scheduled.select.post.where.OR).toContainEqual({
      state: 'PUBLISHED',
      publishedAt: null,
    });
    for (const [args] of findUnique.mock.calls) {
      expect(args.where).toEqual({ id: 'org' });
      expect(args.select.post.where).toMatchObject({
        deletedAt: null,
        parentPostId: null,
      });
    }
  });

  it('retains the five-minute queue lookahead without returning a future date', async () => {
    const upcoming = new Date('2026-12-31T11:05:00Z');
    findUnique
      .mockResolvedValueOnce({ post: [] })
      .mockResolvedValueOnce({ post: [{ publishDate: upcoming }] })
      .mockResolvedValueOnce({ post: [] });

    expect(await repository.getLastPublishDate('org')).toBe(now.getTime());
    expect(findUnique.mock.calls[1][0].select.post.where.OR).toContainEqual({
      state: 'QUEUE',
      publishDate: { lte: upcoming },
    });
  });

  it.each([
    ['legacy', '2026-12-20T09:00:00Z', null, '2026-12-31T09:00:00Z'],
    [
      'delayed',
      '2026-12-20T09:00:00Z',
      '2026-12-31T10:00:00Z',
      '2026-12-31T10:00:00Z',
    ],
    [
      'missed',
      '2026-12-20T09:00:00Z',
      '2026-12-30T10:00:00Z',
      '2026-12-30T10:00:00Z',
    ],
    [
      'due',
      '2026-12-20T11:00:00Z',
      '2026-12-30T11:00:00Z',
      '2026-12-31T11:00:00Z',
    ],
    [
      'previously missed',
      '2026-12-20T11:00:00Z',
      '2026-12-29T11:00:00Z',
      '2026-12-29T11:00:00Z',
    ],
  ])('accounts for a %s repeat', async (_, first, actual, expected) => {
    const publishedAt = actual && new Date(actual);
    findUnique
      .mockResolvedValueOnce({ post: publishedAt ? [{ publishedAt }] : [] })
      .mockResolvedValueOnce({ post: [] })
      .mockResolvedValueOnce({
        post: [
          { publishDate: new Date(first), intervalInDays: 1, publishedAt },
        ],
      });

    expect(await repository.getLastPublishDate('org')).toBe(
      Date.parse(expected)
    );
  });

  it('returns null without a qualifying post', async () => {
    findUnique.mockResolvedValue({ post: [] });
    expect(await repository.getLastPublishDate('org')).toBeNull();
  });
});
