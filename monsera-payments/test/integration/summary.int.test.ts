export {}; // a module, so its top-level names stay its own
/**
 * GET /api/transactions/summary against a real Postgres.
 *
 * Skipped unless TEST_DATABASE_URL is set. The database is TRUNCATED — never
 * point this at real data.
 */
const TEST_DB = process.env.TEST_DATABASE_URL;
const suite = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;

jest.mock('@/middleware/auth', () => ({
  __esModule: true,
  authenticate: (handler: any) => handler,
  authorize: () => (handler: any) => handler,
}));

suite('transaction summary on a real database', () => {
  jest.setTimeout(60_000);
  let prisma: any;
  let GET: (req: any) => Promise<Response>;

  const STAFF = { userId: 900, userType: 'MONSERA_ADMIN', email: 'admin@test' };
  const DISCO_1 = { userId: 901, userType: 'DISCO_ADMIN', email: 'd1@test' };
  const DISCO_2 = { userId: 902, userType: 'DISCO_ADMIN', email: 'd2@test' };
  const AGG = { userId: 903, userType: 'AGGREGATOR', email: 'agg@test' };
  const CUSTOMER = { userId: 904, userType: 'CUSTOMER', email: 'c@test' };

  const DEC_1 = new Date('2026-12-01T10:00:00Z');
  const DEC_10 = new Date('2026-12-10T10:00:00Z');
  const NOV_20 = new Date('2026-11-20T10:00:00Z');

  beforeAll(async () => {
    prisma = (await import('@/lib/prisma')).default;
    GET = (await import('@/app/api/transactions/summary/route')).GET as any;

    const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t: any) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);

    for (const u of [STAFF, DISCO_1, DISCO_2, AGG, CUSTOMER]) {
      await prisma.user.create({ data: { id: u.userId, email: u.email, name: u.email, userType: u.userType, passwordHash: 'x' } });
    }
    const base = { status: 'active', lastInteraction: DEC_1 };
    await prisma.discoAdmin.create({ data: { id: 1, userId: DISCO_1.userId, name: 'D1', mail: 'd1@test', ...base } });
    await prisma.discoAdmin.create({ data: { id: 2, userId: DISCO_2.userId, name: 'D2', mail: 'd2@test', ...base } });
    await prisma.aggregator.create({ data: { id: 1, userId: AGG.userId, name: 'A1', mail: 'agg@test', outstanding: 0, ...base } });
    const customer = await prisma.customer.create({
      data: { meterToken: 'M-1', riskLevel: 'low', outstanding: 0, status: 'active', state: 'active', lastInteraction: DEC_1, dateAdded: DEC_1 },
    });

    let n = 0;
    const tx = async (type: string, date: Date, discoAdminId: number, aggregatorId: number | null, obligationKobo: number, disbursedKobo: number, status = 'successful') =>
      prisma.transactions.create({
        data: {
          transactionId: `T-${++n}`, date, branch: 'M-1', amount: obligationKobo / 100, obligationKobo, disbursedKobo,
          serviceKobo: obligationKobo - disbursedKobo, rateBps: 1000, transactionType: type, transactionStatus: status,
          paymentStatus: type === 'debit' ? 'unpaid' : 'paid', customerId: customer.id, discoAdminId, aggregatorId,
        },
      });
    const obligation = (t: any, remainingKobo: number) =>
      prisma.obligation.create({
        data: {
          transactionId: t.id, meterToken: 'M-1', customerId: customer.id, discoAdminId: t.discoAdminId,
          obligationKobo: t.obligationKobo, disbursedKobo: t.disbursedKobo, serviceKobo: t.serviceKobo, remainingKobo, rateBps: 1000,
          band: 'B', disbursementDate: t.date, expectedRecoveryDate: t.date, watchDate: t.date, delayedDate: t.date, defaultDate: t.date,
        },
      });

    // Disco 1 via the aggregator: two advances in December (one partly
    // repaid, one fully), one in November still owed. Lowercase, as written.
    const a = await tx('debit', DEC_1, 1, 1, 200_000, 181_818);
    const b = await tx('debit', DEC_10, 1, 1, 400_000, 363_636);
    const c = await tx('debit', NOV_20, 1, 1, 700_000, 636_363);
    await obligation(a, 50_000);
    await obligation(b, 0);
    await obligation(c, 700_000);
    await tx('repayment', DEC_10, 1, 1, 150_000, 136_364);
    await tx('repayment', DEC_10, 1, 1, 400_000, 363_636);
    // Disco 2 directly, capitalised as older rows may be, plus a failed debit
    // that must not count.
    const d = await tx('Debit', DEC_10, 2, null, 400_000, 363_636, 'Successful');
    await obligation(d, 400_000);
    await tx('debit', DEC_10, 2, null, 400_000, 363_636, 'failed');

    let k = 0;
    const decision = (decision: string, at: Date, discoAdminId: number | null, aggregatorId: number | null, correlationId: string | null = null) =>
      prisma.decisionLog.create({
        data: {
          decisionId: `dec-${++k}`, meterToken: 'M-1', band: 'B', features: {}, modelVersion: 'v1', parameterVersion: 'v1.0',
          decision, requestedKobo: 200_000, latencyMs: 1, timestampUtc: at, discoAdminId, aggregatorId, correlationId,
        },
      });
    await decision('approved', DEC_1, 1, 1);
    await decision('approved', DEC_10, 1, 1);
    await decision('declined', DEC_10, 1, 1);
    await decision('approved', NOV_20, 1, 1);
    await decision('approved', DEC_10, 2, null);
    await decision('declined', DEC_10, 2, null);
    await decision('declined', DEC_10, 2, null);
    // Logged before decisions recorded their partner: an approval finds its
    // partner through its transaction (T-1: disco 1, aggregator 1); a decline
    // counts only in the all-partners total.
    await decision('approved', DEC_1, null, null, 'T-1');
    await decision('declined', DEC_10, null, null);
    // The engine couldn't answer: a request, but not in the approval rate.
    await decision('error', DEC_10, 2, null);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const call = async (user: any, query = '') => {
    const res = await GET({
      url: `http://payments/api/transactions/summary${query}`,
      headers: { get: () => null },
      user,
    });
    return { status: res.status, body: await res.json() };
  };

  it('staff see every row, over all time', async () => {
    const { status, body } = await call(STAFF);
    expect(status).toBe(200);
    expect(body.data).toEqual({
      from: null,
      to: null,
      creditRequests: { total: 10, approved: 5, declined: 4, errors: 1, approvalRate: 5 / 9 },
      disbursed: { count: 4, disbursedKobo: 181_818 + 363_636 + 636_363 + 363_636, obligationKobo: 1_700_000 },
      repaid: { count: 2, amountKobo: 550_000 },
      outstanding: { obligations: 3, amountKobo: 1_150_000 },
    });
  });

  it('a period limits requests, advances and repayments, but outstanding is always what is owed now', async () => {
    const { body } = await call(STAFF, '?from=2026-12-01T00:00:00Z&to=2026-12-10T00:00:00Z');
    expect(body.data.creditRequests).toEqual({ total: 2, approved: 2, declined: 0, errors: 0, approvalRate: 1 });
    expect(body.data.disbursed).toEqual({ count: 1, disbursedKobo: 181_818, obligationKobo: 200_000 });
    expect(body.data.repaid).toEqual({ count: 0, amountKobo: 0 });
    expect(body.data.outstanding).toEqual({ obligations: 3, amountKobo: 1_150_000 });
  });

  it('a disco sees only its own figures', async () => {
    const { body } = await call(DISCO_2);
    expect(body.data).toMatchObject({
      creditRequests: { total: 4, approved: 1, declined: 2, errors: 1 },
      disbursed: { count: 1, obligationKobo: 400_000 },
      repaid: { count: 0, amountKobo: 0 },
      outstanding: { obligations: 1, amountKobo: 400_000 },
    });
    expect(body.data.creditRequests.approvalRate).toBeCloseTo(1 / 3);
  });

  it('an aggregator sees only what it sent', async () => {
    const { body } = await call(AGG, '?from=2026-12-01T00:00:00Z');
    expect(body.data).toMatchObject({
      creditRequests: { total: 4, approved: 3, declined: 1, errors: 0 },
      disbursed: { count: 2, obligationKobo: 600_000 },
      repaid: { count: 2, amountKobo: 550_000 },
      outstanding: { obligations: 2, amountKobo: 750_000 },
    });
  });

  it("a disco's older approvals count, through their transactions; nobody else's do", async () => {
    const { body } = await call(DISCO_1);
    expect(body.data.creditRequests).toEqual({ total: 5, approved: 4, declined: 1, errors: 0, approvalRate: 0.8 });
  });

  it('other roles see nothing', async () => {
    const { body } = await call(CUSTOMER);
    expect(body.data).toMatchObject({
      creditRequests: { total: 0, approvalRate: null },
      disbursed: { count: 0, disbursedKobo: 0 },
      outstanding: { amountKobo: 0 },
    });
  });

  it('rejects dates it cannot read', async () => {
    expect((await call(STAFF, '?from=yesterday')).status).toBe(400);
  });
});
