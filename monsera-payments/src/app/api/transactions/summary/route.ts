import { Prisma } from '@prisma/client';
import { NextResponse } from '../../../../lib/next-server';
import prisma from '../../../../lib/prisma';
import { authenticate, AuthenticatedRequest } from '../../../../middleware/auth';
import { getCorsHeaders, handleOptions } from '../../../../lib/cors';
import { transactionScopeFor } from '../../../../lib/access-scope';

export function OPTIONS(request: Request) {
  return handleOptions(request);
}

/** Parses an optional ISO date query value; undefined when absent, null when invalid. */
function dateParam(value: string | null): Date | undefined | null {
  if (value === null || value === '') return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Credit decisions by outcome. A decision names its disco and aggregator;
 * one logged before it did (both null) is matched through the transaction
 * it produced, so older approvals still count for their partner. Older
 * declines produced no transaction and count only in the all-partners total.
 */
async function countDecisions(
  partner: { discoAdminId?: number; aggregatorId?: number },
  from?: Date,
  to?: Date
): Promise<{ decision: string; n: number }[]> {
  const conditions: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (from) conditions.push(Prisma.sql`d."timestampUtc" >= ${from}`);
  if (to) conditions.push(Prisma.sql`d."timestampUtc" < ${to}`);
  for (const column of ['discoAdminId', 'aggregatorId'] as const) {
    const id = partner[column];
    if (id === undefined) continue;
    const col = Prisma.raw(`"${column}"`);
    conditions.push(Prisma.sql`(d.${col} = ${id}::int OR (d."discoAdminId" IS NULL AND EXISTS (
      SELECT 1 FROM "Transactions" t WHERE t."transactionId" = d."correlationId" AND t.${col} = ${id}::int)))`);
  }
  return prisma.$queryRaw<{ decision: string; n: number }[]>`
    SELECT d.decision, count(*)::int AS n FROM "DecisionLog" d
     WHERE ${Prisma.join(conditions, ' AND ')}
     GROUP BY d.decision`;
}

/**
 * GET /api/transactions/summary?from=<ISO date>&to=<ISO date>
 *
 * The dashboard totals, added up by the database over every matching row
 * (the transaction list is paged, so totals can't be added up from it).
 *
 * - creditRequests: credit requests in the period: approved, declined, or
 *   errors (the engine couldn't answer); the approval rate leaves errors out.
 *   Declined requests never become transactions; they exist only in the
 *   decision log.
 * - disbursed: advances made in the period.
 * - repaid: repayments received in the period.
 * - outstanding: what is still owed now, whatever the period.
 *
 * `from` is inclusive, `to` exclusive; either may be left out. Partners see
 * only their own figures (the same scope as GET /api/transactions). Amounts
 * are integer kobo.
 */
async function getHandler(request: AuthenticatedRequest) {
  const headers = getCorsHeaders(request.headers.get('origin'));
  try {
    const { searchParams } = new URL(request.url);
    const from = dateParam(searchParams.get('from'));
    const to = dateParam(searchParams.get('to'));
    if (from === null || to === null) {
      return NextResponse.json({ success: false, message: 'from and to must be ISO dates' }, { status: 400, headers });
    }

    const scope = await transactionScopeFor(request.user!);
    const partner: { discoAdminId?: number; aggregatorId?: number } = {};
    if ('discoAdminId' in scope) partner.discoAdminId = scope.discoAdminId as number;
    if ('aggregatorId' in scope) partner.aggregatorId = scope.aggregatorId as number;
    // transactionScopeFor's match-nothing scope (an unknown partner or role).
    const none = 'id' in scope;

    const range = from || to ? { ...(from && { gte: from }), ...(to && { lt: to }) } : undefined;

    const txWhere = (type: string): Prisma.TransactionsWhereInput => ({
      ...scope,
      ...(range && { date: range }),
      transactionType: { equals: type, mode: 'insensitive' },
      transactionStatus: { equals: 'successful', mode: 'insensitive' },
    });
    const obligationWhere: Prisma.ObligationWhereInput = {
      remainingKobo: { gt: 0 },
      ...(partner.discoAdminId !== undefined && { discoAdminId: partner.discoAdminId }),
      ...(partner.aggregatorId !== undefined && { transaction: { aggregatorId: partner.aggregatorId } }),
    };

    const [decisions, disbursed, repaid, outstanding] = none
      ? [[], null, null, null]
      : await Promise.all([
          countDecisions(partner, from ?? undefined, to ?? undefined),
          prisma.transactions.aggregate({ where: txWhere('debit'), _count: { _all: true }, _sum: { disbursedKobo: true, obligationKobo: true } }),
          prisma.transactions.aggregate({ where: txWhere('repayment'), _count: { _all: true }, _sum: { obligationKobo: true } }),
          prisma.obligation.aggregate({ where: obligationWhere, _count: { _all: true }, _sum: { remainingKobo: true } }),
        ]);

    const byDecision = (name: string) => decisions.find((d) => d.decision === name)?.n ?? 0;
    const total = decisions.reduce((sum, d) => sum + d.n, 0);
    const approved = byDecision('approved');
    const declined = byDecision('declined');
    // Requests the engine couldn't answer (decision 'error') are neither: they
    // count as requests but not in the approval rate, so an outage doesn't
    // read as a run of declines.
    const decided = approved + declined;

    return NextResponse.json(
      {
        success: true,
        data: {
          from: from?.toISOString() ?? null,
          to: to?.toISOString() ?? null,
          creditRequests: {
            total,
            approved,
            declined,
            errors: total - decided,
            // Share of decided requests approved, 0–1; null when none were decided.
            approvalRate: decided > 0 ? approved / decided : null,
          },
          disbursed: {
            count: disbursed?._count._all ?? 0,
            disbursedKobo: disbursed?._sum.disbursedKobo ?? 0,
            obligationKobo: disbursed?._sum.obligationKobo ?? 0,
          },
          repaid: {
            count: repaid?._count._all ?? 0,
            amountKobo: repaid?._sum.obligationKobo ?? 0,
          },
          outstanding: {
            obligations: outstanding?._count._all ?? 0,
            amountKobo: outstanding?._sum.remainingKobo ?? 0,
          },
        },
      },
      { headers: { ...headers, 'Cache-Control': 'private, max-age=10' } }
    );
  } catch (error) {
    console.error('Transaction summary error:', error);
    return NextResponse.json({ success: false, message: 'Failed to load transaction summary' }, { status: 500, headers });
  }
}

export const GET = authenticate(getHandler);
