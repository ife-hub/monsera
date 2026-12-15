export {}; // a module, so its top-level names stay its own
/**
 * The scoring features worked out at decision time (lib/scoring-features.ts),
 * against a real Postgres: the one-query vend history, and the request built
 * from it. Skipped unless TEST_DATABASE_URL is set. The database is TRUNCATED.
 */
const TEST_DB = process.env.TEST_DATABASE_URL;
const suite = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;

const DAY = 86_400_000;

suite('scoring features on a real database', () => {
  jest.setTimeout(60_000);
  let prisma: any;
  let sf: typeof import('@/lib/scoring-features');
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  let seq = 0;
  const vend = (meterToken: string, daysAgo: number, amountKobo: number, vendStatus: 'SUCCESSFUL' | 'FAILED' = 'SUCCESSFUL') =>
    prisma.vendRecord.create({
      data: { discoAdminId: 1, partnerVendId: `V-${++seq}`, meterToken, amountKobo, vendType: 'PREPAID_TOKEN', vendStatus, vendedAt: ago(daysAgo) },
    });

  beforeAll(async () => {
    prisma = (await import('@/lib/prisma')).default;
    sf = await import('@/lib/scoring-features');
  });

  beforeEach(async () => {
    const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t: any) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
    await prisma.discoAdmin.create({ data: { id: 1, name: 'APLE', mail: 'aple@test', status: 'active', balance: 0, outstanding: 0, lastInteraction: new Date() } });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('a meter with no vends: empty history, days_since_last_vend null', async () => {
    const h = await sf.loadVendHistory('M-NONE', now);
    expect(h).toEqual({ totalVends: 0, lastSuccessfulAt: null, window: [] });
    expect(sf.buildScoringRequest('M-NONE', 'active', h, false, now).days_since_last_vend).toBeNull();
  });

  it('lifetime count and latest successful vend, the window only for the last 60 days, other meters ignored', async () => {
    await vend('M-1', 120, 100_000);
    await vend('M-1', 90, 200_000);
    await vend('M-1', 30, 300_000);
    await vend('M-1', 5, 500_000, 'FAILED');
    await vend('M-1', 2.5, 400_000);
    await vend('M-OTHER', 1, 999_999);

    const h = await sf.loadVendHistory('M-1', now);
    expect(h.totalVends).toBe(4);
    expect(h.lastSuccessfulAt!.getTime()).toBe(ago(2.5).getTime());
    expect(h.window.map((v) => [v.amountKobo, v.vendStatus]).sort()).toEqual([[300_000, 'SUCCESSFUL'], [400_000, 'SUCCESSFUL'], [500_000, 'FAILED']].sort());
    for (const v of h.window) expect(v.vendedAt).toBeInstanceOf(Date);

    const r = sf.buildScoringRequest('M-1', 'active', h, false, now);
    expect(r).toMatchObject({ total_vends: 4, vend_count_last_60_days: 2, days_since_last_vend: 3, median_vend_amount: 3500, failed_vend_ratio: 33 });
    expect(sf.featureProblems(r)).toEqual([]);
  });

  it('a meter that stopped vending 90 days ago: nothing recent, the real number of days', async () => {
    await vend('M-2', 100, 100_000);
    await vend('M-2', 90, 100_000);
    const r = sf.buildScoringRequest('M-2', 'active', await sf.loadVendHistory('M-2', now), false, now);
    expect(r).toMatchObject({ total_vends: 2, vend_count_last_60_days: 0, days_since_last_vend: 90 });
    expect(sf.featureProblems(r)).toEqual([]);
  });
});
