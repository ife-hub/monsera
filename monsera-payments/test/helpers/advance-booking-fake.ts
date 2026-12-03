import { Prisma } from '@prisma/client';
import { recordDecision } from '@/lib/decision-log';
import { saveIdempotencyRecordTx } from '@/lib/idempotency';
import { recordPartnerChanges } from '@/lib/partner-totals';
import type { AdvanceBooking, AdvanceBookingResult, LockedCustomer } from '@/lib/advance-booking';

/**
 * Unit-test stand-ins for lib/advance-booking.ts, whose two statements write
 * the advance in one go. They make the same writes through the tx mock's
 * per-model calls (transactions.create, obligation.create, decisionLog.create,
 * customer.update, audit.create, saveIdempotencyRecordTx,
 * partnerBalanceChange.createMany), so route tests can keep asserting what
 * an advance writes. The real SQL is covered by
 * test/integration/advance-booking.int.test.ts and ledger.int.test.ts.
 */
export async function fakeLockCustomer(tx: any, { meterToken }: { meterToken: string; band: string }): Promise<LockedCustomer> {
  return tx.customer.findUniqueOrThrow({ where: { meterToken } });
}

export async function fakeBookAdvance(tx: any, b: AdvanceBooking): Promise<AdvanceBookingResult> {
  const openNow = await tx.obligation.count({
    where: { customerId: b.customerId, status: { in: [...b.openStatuses] }, remainingKobo: { gt: 0 } },
  });
  if (openNow >= b.maxOpen) return { booked: false, openNow };

  const t = b.transaction;
  const transaction = await tx.transactions.create({
    data: {
      date: t.date,
      transactionId: t.transactionId,
      aggregatorId: t.aggregatorId,
      customerId: b.customerId,
      branch: b.meterToken,
      amount: new Prisma.Decimal(t.obligationKobo).div(100),
      obligationKobo: t.obligationKobo,
      disbursedKobo: t.disbursedKobo,
      serviceKobo: t.serviceKobo,
      rateBps: t.rateBps,
      transactionType: 'debit',
      transactionStatus: 'successful',
      paymentStatus: 'unpaid',
      discoAdminId: t.discoAdminId,
    },
  });
  const obligation = await tx.obligation.create({
    data: {
      transactionId: transaction.id,
      meterToken: b.meterToken,
      customerId: b.customerId,
      discoAdminId: t.discoAdminId,
      obligationKobo: t.obligationKobo,
      disbursedKobo: t.disbursedKobo,
      serviceKobo: t.serviceKobo,
      remainingKobo: t.obligationKobo,
      rateBps: t.rateBps,
      status: 'Current',
      band: b.band,
      disbursementDate: t.date,
      expectedRecoveryDate: b.windows.expectedRecoveryDate,
      watchDate: b.windows.watchDate,
      delayedDate: b.windows.delayedDate,
      defaultDate: b.windows.defaultDate,
      windowParameterVersion: b.windows.parameterVersion,
    },
  });
  await recordDecision({ ...b.decision, correlationId: t.transactionId }, tx);
  const customer = await tx.customer.update({
    where: { id: b.customerId },
    data: { outstanding: { increment: new Prisma.Decimal(t.obligationKobo).div(100) }, lastInteraction: new Date() },
  });
  await tx.audit.create({ data: { ...b.audit, meterId: b.meterToken } });
  const body: any = b.idempotency.body;
  await saveIdempotencyRecordTx(tx, b.idempotency.key, b.idempotency.callerId, b.idempotency.callerType, b.idempotency.status, {
    ...body,
    data: { ...body.data, obligationId: obligation.id },
  });
  await recordPartnerChanges(tx, b.partnerChanges);
  return { booked: true, transaction, obligationId: obligation.id, customer };
}
