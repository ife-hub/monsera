import { NextResponse } from '../../../../lib/next-server';
import * as Sentry from '../../../../lib/monitoring';
import prisma from '../../../../lib/prisma';
import { authorize, AuthenticatedRequest } from '../../../../middleware/auth';
import { UserType, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { calculateDisbursement, validateDisbursement } from '../../../../lib/calculation';
import { getActiveCreditParameters } from '../../../../lib/credit-parameters';
import { checkIdempotency } from '../../../../lib/idempotency';
import { handleOptions, getCorsHeaders } from '../../../../lib/cors';
import { isEnabled } from '../../../../lib/feature-flags';
import { InsufficientWalletBalanceError } from '../../../../lib/wallets';
import { debitWalletA, walletABalanceKobo } from '../../../../lib/wallet-a';
import { partnerTotals } from '../../../../lib/partner-totals';
import { lockCustomer, bookAdvance } from '../../../../lib/advance-booking';
import { isInCohort } from '../../../../lib/cohort';
import { buildScoringRequest, callScoringEngine, engineRecord, failureReason, featureProblems, loadVendHistory } from '../../../../lib/scoring-features';
import { recordDecision, type DecisionRecord } from '../../../../lib/decision-log';
import { computeWindows } from '../../../../lib/recovery-window';
import { getActiveWindowParameters, getDailyRateKobo } from '../../../../lib/obligation-status';
import { MONEY_TX_OPTIONS, callerGone, isDatabaseOverloaded, overloadedResponse } from '../../../../lib/db-overload';

/** Customer statuses that may never receive a new advance. */
const BLOCKED_CUSTOMER_STATUSES = ['blacklisted', 'inactive', 'suspended', 'blocked'];
const OPEN_OBLIGATION_STATUSES = ['Current', 'Watch', 'Delayed', 'Default'] as const;
// §3.4 / §9.2: hard timeout; no decision on expiry. The engine team aims to
// answer well inside it (handoff §7); the gateway allows money requests 45s,
// so this limit is the one that applies.
const SCORING_TIMEOUT_MS = 8000;

/** A decline decided inside the disbursement transaction (rolls it back). */
class DeclineError extends Error {
  constructor(public reason: string, public rule: string, public extraFeatures: Record<string, unknown> = {}) {
    super(reason);
  }
}

export function OPTIONS(request: Request) {
  return handleOptions(request);
}

/**
 * POST /api/transactions/debit — spec §3 disbursement sequence.
 *
 *   validate request (4xx) → caller, idempotency, API key → operational
 *   controls → §2 calculation + envelope/tier validation (4xx) → §3.2 cohort
 *   check → platform rules (blacklist, concurrency) → §3.4 scoring (8s,
 *   envelope clamp) → one DB transaction: customer lock + re-check,
 *   obligation with §5 windows, decision record, ledger, §3.3 Wallet A guard.
 *
 * Every decline is HTTP 200 with a decision payload (§9.1) and every
 * decision, approved or declined, is written to DecisionLog (§6.1).
 */
async function debitHandler(request: AuthenticatedRequest) {
  const cors = getCorsHeaders(request.headers.get('origin'));
  const json = (body: object, status: number) => NextResponse.json(body, { status, headers: cors });

  try {
    // ── 1. Request validation (malformed = 4xx, §9.1) ──────────────────────
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: 'Request body must be valid JSON' }, 400);
    }
    const { meterToken, amount, disco } = body ?? {};
    if (!meterToken || typeof meterToken !== 'string' || typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return json({ success: false, message: 'Missing or invalid required fields: meterToken, amount, disco' }, 400);
    }

    // ── 2. Caller, idempotency, API key ────────────────────────────────────
    const userType = request.user?.userType;
    const isAggregator = userType === UserType.AGGREGATOR;
    const isDisco = userType === UserType.DISCO_ADMIN;
    if (!isAggregator && !isDisco) {
      return json({ success: false, message: 'Only aggregators or disco admins can perform debit transactions' }, 403);
    }

    const [aggregator, discoAdmin] = await Promise.all([
      isAggregator ? prisma.aggregator.findUnique({ where: { userId: request.user!.userId } }) : Promise.resolve(null),
      isDisco
        ? prisma.discoAdmin.findUnique({ where: { userId: request.user!.userId } })
        : prisma.discoAdmin.findUnique({ where: { name: disco } }),
    ]);
    if (isAggregator && !aggregator) return json({ success: false, message: 'Aggregator account not found' }, 404);
    if (!discoAdmin) return json({ success: false, message: 'Disco not found' }, 404);

    const callerType = isAggregator ? 'aggregator' : 'disco';
    const callerId = isAggregator ? aggregator!.id : discoAdmin.id;

    const idempotencyKey = request.headers.get('Idempotency-Key');
    const idempotencyReplay = await checkIdempotency(idempotencyKey ?? '', callerId, callerType, cors);
    if (idempotencyReplay) return idempotencyReplay;

    const apiKey = request.headers.get('API-Key');
    if (!apiKey) return json({ success: false, message: 'API key is required' }, 401);
    const expectedApiKey = isAggregator ? aggregator!.apiKey : discoAdmin.apiKey;
    if (expectedApiKey !== apiKey) return json({ success: false, message: 'Invalid API key' }, 403);

    const callerStatus = isAggregator ? aggregator!.status : discoAdmin.status;
    if (callerStatus.toLowerCase() !== 'active') return json({ success: false, message: 'Account is not active' }, 403);

    // ── 3. Operational controls ────────────────────────────────────────────
    if (await isEnabled('maintenance_mode')) {
      return json({ success: false, message: 'System is under maintenance. Please try again shortly.' }, 503);
    }

    // ── 4. §2 calculation and envelope validation (rejects write nothing) ─
    const params = await getActiveCreditParameters();
    let calc;
    try {
      calc = calculateDisbursement(amount, params.rateBps);
      validateDisbursement(calc, {
        minObligationKobo: params.minObligationKobo,
        maxObligationKobo: params.maxObligationKobo,
        obligationTiersKobo: params.obligationTiersKobo,
      });
    } catch (validationError: any) {
      return json({ success: false, message: validationError.message }, 400);
    }

    const decisionId = randomUUID();
    // The reads the checks below need don't depend on each other, so they go
    // to the database together: one wait instead of one per read. The checks
    // still run in the same order with the same outcomes; a decline early on
    // only means a few reads were not needed.
    const [customerRow, inCohort, vendMetrics, vendHistory, openObligationCount, disbursementsEnabled, scoringEnabled] = await Promise.all([
      prisma.customer.findUnique({ where: { meterToken } }),
      isInCohort(meterToken),
      // Meter status and tariff band; the scoring figures come from the vend
      // records as they are now (lib/scoring-features.ts).
      prisma.customerVendMetrics.findUnique({ where: { meterToken }, select: { meterStatus: true, tariffBand: true } }),
      loadVendHistory(meterToken),
      // Open advances for this meter (every obligation carries its meterToken;
      // a brand-new meter has none).
      prisma.obligation.count({
        where: { meterToken, status: { in: [...OPEN_OBLIGATION_STATUSES] }, remainingKobo: { gt: 0 } },
      }),
      isEnabled('disbursements_enabled'),
      isEnabled('scoring_engine_enabled'),
    ]);
    const customer = customerRow;
    const baseDecision = {
      decisionId,
      meterToken,
      parameterVersion: params.version,
      requestedKobo: calc.obligationKobo,
      discoAdminId: discoAdmin.id,
      aggregatorId: isAggregator ? aggregator!.id : null,
    };
    // Platform-rule declines: logged (§6.1) and returned as HTTP 200 (§9.1).
    const declineByRule = async (
      rule: string,
      reason: string,
      features: Record<string, unknown>,
      band: string,
      extra: object = {}
    ) => {
      await recordDecision({
        ...baseDecision,
        band,
        features,
        modelVersion: `rule:${rule}`,
        decision: 'declined',
        declineReason: reason,
        latencyMs: 0,
      });
      return json({ success: true, decision: 'declined', reason, requestedKobo: calc!.obligationKobo, decisionId, ...extra }, 200);
    };

    if (!disbursementsEnabled) {
      return declineByRule('disbursements_suspended', 'Disbursements are temporarily suspended. Please try again later.',
        { meter_id: meterToken, disbursements_enabled: false }, customer?.band ?? 'B');
    }

    // ── 5. §3.2 cohort check — no scoring call outside the cohort ─────────
    if (!inCohort) {
      return declineByRule('cohort', 'Meter is not in the participating cohort',
        { meter_id: meterToken, in_cohort: false }, customer?.band ?? 'B');
    }

    // ── 6. Feature vector ──────────────────────────────────────────────────
    const band = customer?.band ?? vendMetrics?.tariffBand ?? 'B';

    // Worked out now from the meter's vend records (handoff §2, §5): a meter
    // that has never vended sends days_since_last_vend = null, and one whose
    // last vend was long ago sends the real number of days.
    const scoringParams = buildScoringRequest(meterToken, vendMetrics?.meterStatus ?? 'Unknown', vendHistory, openObligationCount > 0);
    // Inputs to the platform rules, logged alongside the scoring features.
    const ruleFeatures = {
      in_cohort: true,
      customer_status: customer?.status ?? 'new',
      open_obligation_count: openObligationCount,
      max_concurrent_obligations: params.maxConcurrentObligations,
      max_obligation_kobo: params.maxObligationKobo,
    };
    const features = { ...scoringParams, ...ruleFeatures };

    // ── 7. Platform rules (§6.3 envelope exclusions) ───────────────────────
    if (customer && BLOCKED_CUSTOMER_STATUSES.includes(customer.status.toLowerCase())) {
      return declineByRule('eligibility_exclusion', 'Meter is not eligible for advances', features, band);
    }
    if (openObligationCount >= params.maxConcurrentObligations) {
      return declineByRule('concurrent_obligations', 'Meter already has the maximum number of outstanding advances', features, band);
    }
    if (!scoringEnabled) {
      return declineByRule('scoring_disabled', 'Eligibility check temporarily unavailable. Please try again later.', features, band);
    }

    // Don't call the scoring engine for a caller that has already gone.
    const goneBeforeScoring = callerGone(request);
    if (goneBeforeScoring) return goneBeforeScoring;

    // ── 8. §3.4 scoring — 8s hard timeout, refuse rather than proceed ─────
    // No decision from the engine (invalid features, timeout, HTTP error) is
    // never an approval, and is not a credit decline either: it is logged as
    // `error` (handoff §3, §7). The caller still gets HTTP 200 "declined"
    // (§9.1), with a reason that says whether retrying can help.
    const engineFailed = async (failure: string, reason: string, retryable: boolean, detail: string, latencyMs: number, engineResponse: Prisma.InputJsonValue | null) => {
      await recordDecision({
        ...baseDecision, band, features, modelVersion: 'unknown', decision: 'error',
        declineReason: `Scoring engine error (${failure}): ${detail}`, latencyMs, engineResponse,
      });
      return json({ success: true, decision: 'declined', reason, retryable, requestedKobo: calc!.obligationKobo, decisionId }, 200);
    };

    // §5: the engine's rules for the values, checked before anything is sent.
    const problems = featureProblems(scoringParams);
    if (problems.length) {
      Sentry.captureException(new Error(`Scoring features failed validation: ${problems.join('; ')}`), {
        tags: { component: 'scoring-engine', type: 'scoring_features_invalid' }, extra: { meterToken, decisionId },
      });
      return engineFailed('invalid_features', 'Eligibility check unavailable. Please try again later.', false, problems.join('; '), 0, null);
    }

    // §4: our decision id is the correlation id, so the engine's logs, Sentry
    // and the DecisionLog row all share one key.
    const scoringStartMs = Date.now();
    const outcome = await callScoringEngine(scoringParams, decisionId, SCORING_TIMEOUT_MS);
    const scoringLatencyMs = Date.now() - scoringStartMs;
    const engineResponse = engineRecord(outcome, decisionId);
    if (outcome.kind === 'failure') {
      // §10: scoring service unavailability is a financial-action alert.
      Sentry.captureException(new Error(`Scoring engine ${outcome.failure}: ${outcome.message}`), {
        tags: { component: 'scoring-engine', type: `scoring_${outcome.failure}` },
        extra: { decisionId, correlationIdReturned: outcome.correlationId, httpStatus: outcome.httpStatus },
      });
      const { reason, retryable } = failureReason(outcome.failure);
      return engineFailed(outcome.failure, reason, retryable, outcome.message, scoringLatencyMs, engineResponse);
    }
    const scoringResponse = outcome.body;
    const modelVersion = scoringResponse?.model_version ?? 'unknown';

    // §6.3: the envelope is a hard constraint — a returned limit never
    // exceeds the maximum advance, whatever the score. A missing or invalid
    // limit is a decline (Math.round(NaN) used to compare false and pass).
    const engineLimitKobo = Number.isFinite(Number(scoringResponse?.approved_amount))
      ? Math.round(Number(scoringResponse.approved_amount) * 100)
      : null;
    const approvedLimitKobo = engineLimitKobo === null ? null : Math.min(engineLimitKobo, params.maxObligationKobo);
    const scoredFeatures = { ...features, engine_limit_kobo: engineLimitKobo, score: scoringResponse?.score ?? null };

    let declineReason: string | null = null;
    if (scoringResponse?.eligible !== true) {
      declineReason = scoringResponse?.reason ?? 'Not eligible based on scoring evaluation';
    } else if (approvedLimitKobo === null || approvedLimitKobo <= 0) {
      declineReason = 'Scoring engine approved without a valid approved_amount';
    } else if (approvedLimitKobo < calc.obligationKobo) {
      declineReason = 'Requested amount exceeds approved limit';
    }
    if (declineReason) {
      await recordDecision({
        ...baseDecision, band, features: scoredFeatures, modelVersion, decision: 'declined', declineReason,
        approvedLimitKobo: null, latencyMs: scoringLatencyMs, engineResponse,
      });
      return json({
        success: true, decision: 'declined', reason: declineReason, requestedKobo: calc.obligationKobo,
        approvedKobo: approvedLimitKobo, decisionId,
        scoringEvaluation: { score: scoringResponse?.score, band: scoringResponse?.band },
      }, 200);
    }

    // ── 9. §5 recovery windows, fixed at disbursement ─────────────────────
    const disbursementDate = new Date();
    const [windowParams, dailyRate] = await Promise.all([
      getActiveWindowParameters(),
      getDailyRateKobo(band, disbursementDate),
    ]);
    const windows = computeWindows(calc.disbursedKobo, dailyRate, disbursementDate, windowParams);
    const approvedDecision: DecisionRecord = {
      ...baseDecision, band, features: scoredFeatures, modelVersion, decision: 'approved',
      approvedLimitKobo, latencyMs: scoringLatencyMs, engineResponse,
    };

    // ── 10. One transaction: register, book, guard Wallet A ───────────────
    // Order matters for throughput: per-meter work first; rows shared by
    // every advance (disco, aggregator, Wallet A) last, so their locks are
    // held for milliseconds. Wallet A is locked and re-checked before it is
    // debited (§3.3); if it is short, everything rolls back.
    // Nor open the disbursement transaction for one (nothing has been written).
    const goneBeforeTx = callerGone(request);
    if (goneBeforeTx) return goneBeforeTx;

    let result;
    try {
      result = await prisma.$transaction(async (tx) => {
        // Customer: create if new (race-safe), lock, re-check — one statement
        // (lib/advance-booking.ts). Two first-ever advances for one meter must
        // not both pass or 500 on the unique key.
        const locked = await lockCustomer(tx, { meterToken, band });

        if (BLOCKED_CUSTOMER_STATUSES.includes(locked.status.toLowerCase())) {
          throw new DeclineError('Meter is not eligible for advances', 'eligibility_exclusion', { customer_status: locked.status });
        }

        const transactionId = `DBT-${Date.now()}-${Math.random().toString(36).slice(2, 11).toUpperCase()}`;
        const responseBodyForIdempotency = {
          success: true,
          decision: 'approved',
          message: 'Debit transaction processed successfully',
          data: {
            transactionId,
            obligationId: null as number | null, // filled in with the new obligation's id
            decisionId,
            calculation: {
              obligationKobo: calc.obligationKobo,
              disbursedKobo: calc.disbursedKobo,
              serviceKobo: calc.serviceKobo,
              rateBps: calc.rateBps,
            },
          },
        };

        // One statement (lib/advance-booking.ts): re-check the meter's open
        // advances under the customer lock, then write the transaction, its
        // §3.7 obligation (full amount, status Current), the §6.1 approved
        // decision (so "approved" always has a transaction behind it), the
        // customer's total, the audit line, the idempotency record (inside
        // this transaction, not after commit) and the disco/aggregator total
        // changes — recorded as pending changes, not updates to the partner
        // rows every advance would queue on (lib/partner-totals.ts).
        const booking = await bookAdvance(tx, {
          customerId: locked.id,
          meterToken,
          band: locked.band,
          openStatuses: OPEN_OBLIGATION_STATUSES,
          maxOpen: params.maxConcurrentObligations,
          transaction: {
            transactionId,
            date: disbursementDate,
            aggregatorId: isAggregator ? aggregator!.id : null,
            discoAdminId: discoAdmin.id,
            obligationKobo: calc.obligationKobo,
            disbursedKobo: calc.disbursedKobo,
            serviceKobo: calc.serviceKobo,
            rateBps: calc.rateBps,
          },
          windows: {
            expectedRecoveryDate: windows.expectedRecoveryDate,
            watchDate: windows.watchDate,
            delayedDate: windows.delayedDate,
            defaultDate: windows.defaultDate,
            parameterVersion: windowParams.version,
          },
          decision: approvedDecision,
          audit: {
            userId: request.user!.userId,
            employeeName: request.user!.email,
            emailAddress: request.user!.email,
            activity: `Debit ${transactionId}: meterToken=${meterToken}, obligation=${calc.obligationKobo}k, disbursed=${calc.disbursedKobo}k, service=${calc.serviceKobo}k, decision=${decisionId}`,
          },
          idempotency: { key: idempotencyKey!, callerId, callerType, status: 201, body: responseBodyForIdempotency },
          partnerChanges: [
            { partnerType: 'disco', partnerId: discoAdmin.id, balanceDeltaKobo: -calc.disbursedKobo, outstandingDeltaKobo: calc.disbursedKobo, reference: transactionId },
            ...(isAggregator && aggregator
              ? [{ partnerType: 'aggregator' as const, partnerId: aggregator.id, outstandingDeltaKobo: calc.disbursedKobo, reference: transactionId }]
              : []),
          ],
        });
        if (!booking.booked) {
          throw new DeclineError('Meter already has the maximum number of outstanding advances', 'concurrent_obligations', { open_obligation_count: booking.openNow });
        }

        // ── Shared rows last ──
        // §3.3/§7.2: taken from a Wallet A row that can cover it, checked under
        // its lock; never negative. §3.6: only the disbursed (token) value
        // leaves Wallet A; Wallet B is untouched. Wallet A is split into
        // sub-wallets so several advances can commit at once (lib/wallet-a.ts).
        const { newBalanceKobo } = await debitWalletA(
          tx, calc.disbursedKobo, 'disbursement',
          `Disbursement for meter ${meterToken}: ${calc.disbursedKobo} kobo`, transactionId
        );

        const obligation = {
          id: booking.obligationId,
          status: 'Current',
          obligationKobo: calc.obligationKobo,
          disbursedKobo: calc.disbursedKobo,
          serviceKobo: calc.serviceKobo,
          remainingKobo: calc.obligationKobo,
          expectedRecoveryDate: windows.expectedRecoveryDate,
          watchDate: windows.watchDate,
          delayedDate: windows.delayedDate,
          defaultDate: windows.defaultDate,
        };
        return { transaction: booking.transaction, obligation, updatedCustomer: booking.customer, rowBalanceKobo: newBalanceKobo };
      }, MONEY_TX_OPTIONS);
    } catch (txError: any) {
      // Declined inside the transaction (it rolled back, nothing was
      // written): record the final decision (§6.1) and return 200 (§9.1).
      if (txError instanceof DeclineError || txError instanceof InsufficientWalletBalanceError) {
        const isWallet = txError instanceof InsufficientWalletBalanceError;
        const reason = isWallet ? 'Credit wallet exhausted. New advances temporarily unavailable.' : txError.reason;
        await recordDecision({
          ...approvedDecision,
          decision: 'declined',
          declineReason: isWallet ? `Wallet A balance insufficient: ${reason}` : `${reason} (rule:${(txError as DeclineError).rule})`,
          approvedLimitKobo: null,
          features: {
            ...scoredFeatures,
            ...(isWallet
              ? { wallet_a_balance_kobo: (txError as InsufficientWalletBalanceError).balanceKobo }
              : (txError as DeclineError).extraFeatures),
          },
        });
        return json({ success: true, decision: 'declined', reason, requestedKobo: calc.obligationKobo, decisionId }, 200);
      }
      throw txError;
    }

    // §7.2: configurable low-balance threshold raises an alert.
    // Wallet A's balance is the sum of its rows. Every row being below the
    // threshold is necessary for the total to be, so the (cheap) total is
    // only read when the row this advance used is low.
    const lowBalanceThreshold = Number(process.env.LOW_WALLET_A_BALANCE_KOBO ?? '5000000');
    const walletAKobo = result.rowBalanceKobo < lowBalanceThreshold ? await walletABalanceKobo() : Infinity;
    if (walletAKobo < lowBalanceThreshold) {
      const message = `ALERT: Wallet A balance low. Remaining: ${walletAKobo} kobo. Top up required.`;
      Sentry.captureMessage(message, { level: 'warning', tags: { type: 'low_wallet_a_balance' } });
      await prisma.audit.create({ data: { employeeName: 'System', emailAddress: 'system@monsera.com', activity: message } });
    }

    return json({
      success: true,
      decision: 'approved',
      message: 'Debit transaction processed successfully',
      data: {
        transaction: result.transaction,
        obligation: {
          id: result.obligation.id,
          status: result.obligation.status,
          obligationKobo: result.obligation.obligationKobo,
          disbursedKobo: result.obligation.disbursedKobo,
          serviceKobo: result.obligation.serviceKobo,
          remainingKobo: result.obligation.remainingKobo,
          expectedRecoveryDate: result.obligation.expectedRecoveryDate,
          watchDate: result.obligation.watchDate,
          delayedDate: result.obligation.delayedDate,
          defaultDate: result.obligation.defaultDate,
        },
        calculation: {
          obligationKobo: calc.obligationKobo,
          disbursedKobo: calc.disbursedKobo,
          serviceKobo: calc.serviceKobo,
          rateBps: calc.rateBps,
        },
        customer: {
          id: result.updatedCustomer.id,
          meterToken: result.updatedCustomer.meterToken,
          newOutstanding: Number(result.updatedCustomer.outstanding),
          status: result.updatedCustomer.status,
        },
        disco: {
          id: discoAdmin.id,
          name: discoAdmin.name,
          // Exact current figure: the disco's row plus changes not yet folded in.
          newBalance: (await partnerTotals('disco', discoAdmin.id)).balanceKobo / 100,
        },
        scoringEvaluation: {
          decision: 'approved',
          score: scoringResponse?.score,
          band: scoringResponse?.band,
          approvedLimitKobo,
          requestedKobo: calc.obligationKobo,
          decisionId,
        },
      },
    }, 201);
  } catch (error: any) {
    if (isDatabaseOverloaded(error)) return overloadedResponse(cors, 'debit', error);
    Sentry.captureException(error, { tags: { type: 'disbursement_failure' } });
    console.error('Debit transaction error:', error);
    return json({ success: false, message: 'Failed to process debit transaction' }, 500);
  }
}

/**
 * @swagger
 * /api/transactions/debit:
 *   post:
 *     summary: Process a debit (disbursement) transaction for a customer
 *     description: >
 *       Runs eligibility scoring and, if approved, disburses funds against the disco's wallet,
 *       creates a customer obligation, and logs the credit decision. Requires both a bearer
 *       token and an API-Key header. Declined outcomes (scoring, insufficient balance, disabled
 *       features) are returned as HTTP 200 with `decision: "declined"`, not as errors.
 *     tags: [Transactions]
 *     security:
 *       - bearerAuth: []
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema:
 *           type: string
 *         description: Unique key to safely retry the same debit request.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [meterToken, amount, disco]
 *             properties:
 *               meterToken:
 *                 type: string
 *               amount:
 *                 type: number
 *                 description: >
 *                   Obligation (amount repayable) in naira. Must be one of the
 *                   configured tiers — ₦2,000, ₦4,000 or ₦7,000 for the pilot.
 *               disco:
 *                 type: string
 *                 description: Disco name (used when the caller is an aggregator).
 *     responses:
 *       201:
 *         description: Debit approved and processed successfully.
 *       200:
 *         description: >
 *           Application declined — meter outside the cohort, blacklisted, already
 *           holding the maximum number of advances, scoring decline or timeout,
 *           insufficient Wallet A balance, or disbursements suspended.
 *       400:
 *         description: Missing or invalid required fields.
 *       401:
 *         description: Missing API key.
 *       403:
 *         description: Invalid API key, caller not active, or caller role not permitted.
 *       404:
 *         description: Aggregator or disco account not found.
 *       500:
 *         description: Failed to process debit transaction.
 */
export const POST = authorize(UserType.AGGREGATOR, UserType.DISCO_ADMIN)(debitHandler);