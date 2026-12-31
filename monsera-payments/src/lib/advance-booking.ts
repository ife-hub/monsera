import { Prisma } from '@prisma/client';
import type { DecisionRecord } from './decision-log';
import { idempotencyExpiry } from './idempotency';
import { partnerChangeRows, type PartnerChange } from './partner-totals';

/**
 * The advance's writes, in as few round trips as possible.
 *
 * Under load an advance's transaction was open for ~360ms although the
 * database did only a few milliseconds of work: it sent about 13 statements
 * one at a time (customer insert, lock, read, count, transaction, obligation,
 * decision, customer total, audit, idempotency record, partner change, ...),
 * and between each one the database sat "idle in transaction" waiting for the
 * app. These two statements do the same work:
 *
 *   lockCustomer  create-if-new + lock + read the customer          (was 2-3)
 *   bookAdvance   concurrency re-check + every row the advance writes (was 9)
 *
 * Same rows, same values, same single transaction: nothing about the money
 * changes. Wallet A is still debited afterwards by debitWalletA (lib/wallet-a.ts),
 * and if it is short the caller's transaction rolls all of this back.
 */

export interface LockedCustomer {
  id: number;
  meterToken: string;
  band: string;
  status: string;
  outstanding: Prisma.Decimal;
}

/** A timestamp(3) value holding the UTC wall-clock time, as Prisma writes them. */
const ts = (d: Date) => Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * Creates the customer if the meter is new, locks its row, and returns it, in
 * one statement. Race-safe: two first advances for one meter both end up
 * holding (in turn) the same single row. The no-op update on conflict is what
 * takes the row lock, exactly as SELECT ... FOR UPDATE did.
 */
export async function lockCustomer(
  tx: Prisma.TransactionClient,
  { meterToken, band }: { meterToken: string; band: string }
): Promise<LockedCustomer> {
  const [row] = await tx.$queryRaw<LockedCustomer[]>`
    INSERT INTO "Customers"
      ("meterToken", "lastInteraction", "riskLevel", outstanding, status, state, band, "dateAdded")
    VALUES
      (${meterToken}, NOW(), 'low', 0, 'active', 'active', ${band}::"TariffBand", NOW())
    ON CONFLICT ("meterToken") DO UPDATE SET "meterToken" = EXCLUDED."meterToken"
    RETURNING id, "meterToken", band::text AS band, status, outstanding`;
  return row;
}

export interface AdvanceBooking {
  customerId: number;
  meterToken: string;
  band: string;
  /** Statuses that count as an open advance, and how many may be open at once. */
  openStatuses: readonly string[];
  maxOpen: number;
  transaction: {
    transactionId: string;
    date: Date;
    aggregatorId: number | null;
    discoAdminId: number;
    obligationKobo: number;
    disbursedKobo: number;
    serviceKobo: number;
    rateBps: number;
  };
  windows: {
    expectedRecoveryDate: Date;
    watchDate: Date;
    delayedDate: Date;
    defaultDate: Date;
    parameterVersion: string | null;
  };
  /** The approved decision (§6.1); correlationId is set to the transaction id. */
  decision: DecisionRecord;
  audit: { userId: number | null; employeeName: string; emailAddress: string; activity: string };
  /** The idempotency record; `data.obligationId` is filled in with the new obligation's id. */
  idempotency: { key: string; callerId: number; callerType: 'aggregator' | 'disco'; status: number; body: object };
  partnerChanges: PartnerChange[];
}

export type AdvanceBookingResult =
  | { booked: false; openNow: number }
  | {
      booked: true;
      /** The Transactions row, as Prisma returns it. */
      transaction: Record<string, unknown> & { id: number; transactionId: string };
      obligationId: number;
      customer: { id: number; meterToken: string; outstanding: Prisma.Decimal; status: string };
    };

/**
 * Re-checks the meter's open advances (under the customer lock taken by
 * lockCustomer, so with a snapshot that sees any advance committed before it)
 * and, if one more is allowed, writes in a single statement: the transaction,
 * its obligation, the approved decision, the customer's new outstanding total,
 * the audit line, the idempotency record and the partner-total changes.
 * Every write hangs off the new transaction row, so when the limit is reached
 * nothing at all is written and `booked` is false.
 */
export async function bookAdvance(tx: Prisma.TransactionClient, b: AdvanceBooking): Promise<AdvanceBookingResult> {
  const t = b.transaction;
  const w = b.windows;
  const d = { ...b.decision, correlationId: t.transactionId };
  const now = new Date();
  const partners = partnerChangeRows(b.partnerChanges, now);
  const amountNaira = Prisma.sql`${t.obligationKobo}::numeric / 100`;

  const partnerCte = partners.length
    ? Prisma.sql`, p AS (
        INSERT INTO "PartnerBalanceChange"
          ("partnerType", "partnerId", "balanceDeltaKobo", "outstandingDeltaKobo", "interactionAt", reference)
        SELECT v."partnerType", v."partnerId", v."balanceDeltaKobo", v."outstandingDeltaKobo", ${ts(now)}, v.reference
          FROM t, (VALUES ${Prisma.join(
            partners.map((r) => Prisma.sql`(${r.partnerType}::text, ${r.partnerId}::int, ${r.balanceDeltaKobo}::int, ${r.outstandingDeltaKobo}::int, ${r.reference}::text)`)
          )}) AS v("partnerType", "partnerId", "balanceDeltaKobo", "outstandingDeltaKobo", reference)
        RETURNING id)`
    : Prisma.empty;

  const [row] = await tx.$queryRaw<any[]>`
    WITH guard AS (
      SELECT count(*)::int AS n FROM "Obligation"
       WHERE "customerId" = ${b.customerId}::int
         AND status::text IN (${Prisma.join(b.openStatuses.map((s) => Prisma.sql`${s}::text`))})
         AND "remainingKobo" > 0
    ), t AS (
      INSERT INTO "Transactions"
        (date, "transactionId", "aggregatorId", "customerId", branch, amount,
         "obligationKobo", "disbursedKobo", "serviceKobo", "rateBps",
         "transactionType", "transactionStatus", "paymentStatus", "discoAdminId")
      SELECT ${ts(t.date)}, ${t.transactionId}::text, ${t.aggregatorId}::int, ${b.customerId}::int, ${b.meterToken}::text, ${amountNaira},
             ${t.obligationKobo}::int, ${t.disbursedKobo}::int, ${t.serviceKobo}::int, ${t.rateBps}::int,
             'debit', 'successful', 'unpaid', ${t.discoAdminId}::int
       WHERE (SELECT n FROM guard) < ${b.maxOpen}::int
      RETURNING *
    ), o AS (
      INSERT INTO "Obligation"
        ("transactionId", "meterToken", "customerId", "discoAdminId",
         "obligationKobo", "disbursedKobo", "serviceKobo", "remainingKobo", "rateBps",
         status, band, "disbursementDate", "expectedRecoveryDate", "watchDate", "delayedDate", "defaultDate",
         "windowParameterVersion")
      SELECT t.id, ${b.meterToken}::text, ${b.customerId}::int, ${t.discoAdminId}::int,
             ${t.obligationKobo}::int, ${t.disbursedKobo}::int, ${t.serviceKobo}::int, ${t.obligationKobo}::int, ${t.rateBps}::int,
             'Current'::"ObligationStatus", ${b.band}::"TariffBand", ${ts(t.date)}, ${ts(w.expectedRecoveryDate)},
             ${ts(w.watchDate)}, ${ts(w.delayedDate)}, ${ts(w.defaultDate)},
             ${w.parameterVersion}::text
        FROM t
      RETURNING id
    ), dl AS (
      INSERT INTO "DecisionLog"
        ("decisionId", "meterToken", band, features, "modelVersion", "parameterVersion", decision,
         "declineReason", "approvedLimitKobo", "requestedKobo", "latencyMs", "timestampUtc", "correlationId", "engineResponse",
         "discoAdminId", "aggregatorId")
      SELECT ${d.decisionId}::text, ${d.meterToken}::text, ${d.band}::text, ${JSON.stringify(d.features)}::jsonb,
             ${d.modelVersion}::text, ${d.parameterVersion}::text, ${d.decision}::text,
             ${d.decision === 'approved' ? null : (d.declineReason ?? 'Not eligible')}::text,
             ${d.approvedLimitKobo ?? null}::int, ${d.requestedKobo}::int, ${d.latencyMs}::int, ${ts(now)}, ${d.correlationId}::text,
             ${d.engineResponse == null ? null : JSON.stringify(d.engineResponse)}::jsonb,
             ${d.discoAdminId ?? null}::int, ${d.aggregatorId ?? null}::int
        FROM t
      RETURNING id
    ), c AS (
      UPDATE "Customers"
         SET outstanding = outstanding + ${amountNaira}, "lastInteraction" = ${ts(now)}
       WHERE id = ${b.customerId}::int AND EXISTS (SELECT 1 FROM t)
      RETURNING id, "meterToken", outstanding, status
    ), a AS (
      INSERT INTO "Audit" (date, "userId", "employeeName", "emailAddress", activity, "meterId")
      SELECT ${ts(now)}, ${b.audit.userId}::int, ${b.audit.employeeName}::text, ${b.audit.emailAddress}::text,
             ${b.audit.activity}::text, ${b.meterToken}::text
        FROM t
      RETURNING id
    ), i AS (
      INSERT INTO "IdempotencyRecord" (key, "aggregatorId", "discoAdminId", "responseStatus", "responseBody", "expiresAt")
      SELECT ${b.idempotency.key}::text,
             ${b.idempotency.callerType === 'aggregator' ? b.idempotency.callerId : null}::int,
             ${b.idempotency.callerType === 'disco' ? b.idempotency.callerId : null}::int,
             ${b.idempotency.status}::int,
             jsonb_set(${JSON.stringify(b.idempotency.body)}::jsonb, '{data,obligationId}', to_jsonb(o.id)),
             ${ts(idempotencyExpiry())}
        FROM o
      RETURNING id
    )${partnerCte}
    SELECT (SELECT n FROM guard) AS "openNow",
           t.*,
           (SELECT id FROM o) AS "obligationRowId",
           (SELECT outstanding FROM c) AS "customerOutstanding",
           (SELECT status FROM c) AS "customerStatus",
           (SELECT "meterToken" FROM c) AS "customerMeterToken"
      FROM guard LEFT JOIN t ON true`;

  if (row?.id == null) return { booked: false, openNow: Number(row?.openNow ?? 0) };

  const { openNow: _n, obligationRowId, customerOutstanding, customerStatus, customerMeterToken, ...transaction } = row;
  return {
    booked: true,
    transaction,
    obligationId: obligationRowId,
    customer: { id: b.customerId, meterToken: customerMeterToken, outstanding: customerOutstanding, status: customerStatus },
  };
}
