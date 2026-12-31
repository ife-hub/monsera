export {}; // a module, so its top-level names stay its own
/**
 * The advance's writes in two statements (lib/advance-booking.ts), against a
 * real Postgres: every row written as before, the open-advance limit re-checked
 * under the customer lock, and nothing written when the limit is reached.
 *
 * Skipped unless TEST_DATABASE_URL is set. The database is TRUNCATED — never
 * point this at real data.
 */
const TEST_DB = process.env.TEST_DATABASE_URL;
const suite = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;

const DAY = 86_400_000;

suite('advance booking on a real database', () => {
  jest.setTimeout(60_000);
  let prisma: any;
  let ab: typeof import('@/lib/advance-booking');
  let userId: number;

  beforeAll(async () => {
    prisma = (await import('@/lib/prisma')).default;
    ab = await import('@/lib/advance-booking');
  });

  beforeEach(async () => {
    const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t: any) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
    userId = (await prisma.user.create({ data: { email: 'agg@test', passwordHash: 'x', name: 'Agg', userType: 'AGGREGATOR', updatedAt: new Date() } })).id;
    await prisma.discoAdmin.create({ data: { id: 1, name: 'APLE', mail: 'aple@test', status: 'active', balance: 0, outstanding: 0, lastInteraction: new Date() } });
    await prisma.aggregator.create({ data: { id: 1, userId, name: 'Agg', mail: 'agg@test', status: 'active', outstanding: 0, lastInteraction: new Date() } });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  let seq = 0;
  const booking = (customerId: number, meterToken: string, band = 'B', maxOpen = 1) => {
    const transactionId = `DBT-TEST-${++seq}`;
    const date = new Date('2026-12-01T10:00:00.000Z');
    return {
      customerId,
      meterToken,
      band,
      openStatuses: ['Current', 'Watch', 'Delayed', 'Default'],
      maxOpen,
      transaction: { transactionId, date, aggregatorId: 1, discoAdminId: 1, obligationKobo: 400_000, disbursedKobo: 363_636, serviceKobo: 36_364, rateBps: 1000 },
      windows: {
        expectedRecoveryDate: new Date(date.getTime() + 3 * DAY),
        watchDate: new Date(date.getTime() + 7 * DAY),
        delayedDate: new Date(date.getTime() + 13 * DAY),
        defaultDate: new Date(date.getTime() + 21 * DAY),
        parameterVersion: 'spec-5.2',
      },
      decision: {
        decisionId: `dec-${seq}`, meterToken, band, features: { meter_id: meterToken, in_cohort: true, open_obligation_count: 0 },
        modelVersion: 'v1', parameterVersion: 'v1.0', decision: 'approved' as const, approvedLimitKobo: 700_000, requestedKobo: 400_000, latencyMs: 42,
        engineResponse: { correlationIdSent: `dec-${seq}`, correlationIdReturned: 'eng-1', httpStatus: 200, body: { eligible: true, band: 'B' } },
        discoAdminId: 1, aggregatorId: 1,
      },
      audit: { userId, employeeName: 'agg@test', emailAddress: 'agg@test', activity: `Debit ${transactionId}` },
      idempotency: {
        key: `idem-${seq}`, callerId: 1, callerType: 'aggregator' as const, status: 201,
        body: { success: true, decision: 'approved', data: { transactionId, obligationId: null, decisionId: `dec-${seq}` } },
      },
      partnerChanges: [
        { partnerType: 'disco' as const, partnerId: 1, balanceDeltaKobo: -363_636, outstandingDeltaKobo: 363_636, reference: transactionId },
        { partnerType: 'aggregator' as const, partnerId: 1, outstandingDeltaKobo: 363_636, reference: transactionId },
      ],
    };
  };

  const book = (meterToken: string, band = 'B', maxOpen = 1) =>
    prisma.$transaction(async (tx: any) => {
      const customer = await ab.lockCustomer(tx, { meterToken, band });
      return { customer, result: await ab.bookAdvance(tx, booking(customer.id, meterToken, customer.band, maxOpen)) };
    });

  it('lockCustomer creates a new customer once and returns the same row after', async () => {
    const first = await prisma.$transaction((tx: any) => ab.lockCustomer(tx, { meterToken: 'M-1', band: 'A' }));
    const again = await prisma.$transaction((tx: any) => ab.lockCustomer(tx, { meterToken: 'M-1', band: 'C' }));
    expect(first).toMatchObject({ meterToken: 'M-1', band: 'A', status: 'active' });
    expect(again.id).toBe(first.id);
    expect(again.band).toBe('A'); // an existing customer keeps its band
    expect(await prisma.customer.count()).toBe(1);
  });

  it('writes every row of the advance, with the values the old per-row writes used', async () => {
    const { customer, result } = await book('M-2', 'A');
    expect(result.booked).toBe(true);
    if (!result.booked) return;

    const t = await prisma.transactions.findUniqueOrThrow({ where: { transactionId: result.transaction.transactionId } });
    expect(t).toMatchObject({
      customerId: customer.id, aggregatorId: 1, discoAdminId: 1, branch: 'M-2',
      obligationKobo: 400_000, disbursedKobo: 363_636, serviceKobo: 36_364, rateBps: 1000,
      transactionType: 'debit', transactionStatus: 'successful', paymentStatus: 'unpaid',
    });
    expect(Number(t.amount)).toBe(4000);
    expect(t.date.toISOString()).toBe('2026-12-01T10:00:00.000Z');
    expect(result.transaction.id).toBe(t.id);

    const o = await prisma.obligation.findUniqueOrThrow({ where: { id: result.obligationId } });
    expect(o).toMatchObject({
      transactionId: t.id, meterToken: 'M-2', customerId: customer.id, discoAdminId: 1,
      obligationKobo: 400_000, disbursedKobo: 363_636, serviceKobo: 36_364, remainingKobo: 400_000, rateBps: 1000,
      status: 'Current', band: 'A', windowParameterVersion: 'spec-5.2',
    });
    expect(o.defaultDate.toISOString()).toBe('2026-12-22T10:00:00.000Z');

    const d = await prisma.decisionLog.findFirstOrThrow();
    expect(d).toMatchObject({ decision: 'approved', declineReason: null, correlationId: t.transactionId, approvedLimitKobo: 700_000, requestedKobo: 400_000, latencyMs: 42, band: 'A', discoAdminId: 1, aggregatorId: 1 });
    expect(d.features).toEqual({ meter_id: 'M-2', in_cohort: true, open_obligation_count: 0 });
    expect(d.engineResponse).toEqual({ correlationIdSent: d.decisionId, correlationIdReturned: 'eng-1', httpStatus: 200, body: { eligible: true, band: 'B' } });

    const c = await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } });
    expect(Number(c.outstanding)).toBe(4000);
    expect(Number(result.customer.outstanding)).toBe(4000);

    const a = await prisma.audit.findFirstOrThrow();
    expect(a).toMatchObject({ userId, meterId: 'M-2', activity: `Debit ${t.transactionId}` });

    const i = await prisma.idempotencyRecord.findFirstOrThrow();
    expect(i).toMatchObject({ aggregatorId: 1, discoAdminId: null, responseStatus: 201 });
    expect(i.responseBody.data.obligationId).toBe(o.id);
    expect(i.expiresAt.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);

    const p = await prisma.partnerBalanceChange.findMany({ orderBy: { id: 'asc' } });
    expect(p).toEqual([
      expect.objectContaining({ partnerType: 'disco', partnerId: 1, balanceDeltaKobo: -363_636, outstandingDeltaKobo: 363_636, reference: t.transactionId, appliedAt: null }),
      expect.objectContaining({ partnerType: 'aggregator', partnerId: 1, balanceDeltaKobo: 0, outstandingDeltaKobo: 363_636, reference: t.transactionId }),
    ]);
  });

  it('writes nothing when the meter already has the maximum open advances', async () => {
    await book('M-3');
    const before = await Promise.all(['transactions', 'obligation', 'decisionLog', 'audit', 'idempotencyRecord', 'partnerBalanceChange'].map((m) => prisma[m].count()));

    const { result } = await book('M-3');

    expect(result).toEqual({ booked: false, openNow: 1 });
    const after = await Promise.all(['transactions', 'obligation', 'decisionLog', 'audit', 'idempotencyRecord', 'partnerBalanceChange'].map((m) => prisma[m].count()));
    expect(after).toEqual(before);
    expect(Number((await prisma.customer.findFirstOrThrow()).outstanding)).toBe(4000);
  });

  it('allows another advance once the open one is repaid, or when the limit allows more', async () => {
    await book('M-4');
    expect((await book('M-4', 'B', 2)).result.booked).toBe(true);
    await prisma.obligation.updateMany({ data: { remainingKobo: 0, status: 'Discharged' } });
    expect((await book('M-4')).result.booked).toBe(true);
  });

  it('two simultaneous first advances for one new meter: exactly one is booked', async () => {
    for (let round = 0; round < 10; round++) {
      const meter = `M-RACE-${round}`;
      const results = await Promise.all([book(meter), book(meter)]);
      expect(results.map((r: any) => r.result.booked).sort()).toEqual([false, true]);
      expect(await prisma.obligation.count({ where: { meterToken: meter } })).toBe(1);
      expect(await prisma.customer.count({ where: { meterToken: meter } })).toBe(1);
    }
  });
});
