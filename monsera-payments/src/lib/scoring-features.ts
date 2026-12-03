import { Prisma } from '@prisma/client';
import prisma from './prisma';
import { computeVendMetrics, METRICS_WINDOW_DAYS, type VendForMetrics } from './vend-metrics';

/**
 * The scoring engine's request (Credit Engine handoff §2) and its rules for
 * the feature values (§5), worked out when the decision is made.
 *
 * CustomerVendMetrics is only recalculated when a meter's vends arrive, so a
 * meter that stops vending keeps its old "last 60 days" figures, and its
 * days-since-last-vend was 0 whenever it had no vend in the window (read by
 * the engine as "vended today"). Here every figure comes from the meter's
 * vend records as they are now, with the same formulas (lib/vend-metrics.ts),
 * in one query.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ScoringRequest {
  meter_id: string;
  meter_status: string;
  total_vends: number;
  vend_count_last_60_days: number;
  /** null when the meter has never vended (§5). */
  days_since_last_vend: number | null;
  median_vend_amount: number;
  vend_amount_volatility: number;
  inter_vend_variance: number;
  failed_vend_ratio: number;
  has_active_obligation: boolean;
}

export interface VendHistory {
  /** Successful vends, ever. */
  totalVends: number;
  /** The latest successful vend, ever (null if none). */
  lastSuccessfulAt: Date | null;
  /** Every vend in the last METRICS_WINDOW_DAYS days, successful or not. */
  window: VendForMetrics[];
}

/** One round trip: lifetime count and latest successful vend, plus the window's vends. */
export async function loadVendHistory(meterToken: string, now: Date = new Date()): Promise<VendHistory> {
  const windowStart = new Date(now.getTime() - METRICS_WINDOW_DAYS * MS_PER_DAY).toISOString();
  const [row] = await prisma.$queryRaw<{ total: number; lastMs: number | null; window: { a: number; t: number; s: string }[] }[]>`
    SELECT
      (SELECT count(*)::int FROM "VendRecord" WHERE "meterToken" = ${meterToken} AND "vendStatus" = 'SUCCESSFUL') AS total,
      (SELECT (EXTRACT(EPOCH FROM max("vendedAt")) * 1000)::float8 FROM "VendRecord"
        WHERE "meterToken" = ${meterToken} AND "vendStatus" = 'SUCCESSFUL') AS "lastMs",
      COALESCE((SELECT json_agg(json_build_object('a', "amountKobo", 't', EXTRACT(EPOCH FROM "vendedAt") * 1000, 's', "vendStatus"))
                  FROM "VendRecord"
                 WHERE "meterToken" = ${meterToken}
                   AND "vendedAt" >= (${windowStart}::timestamptz AT TIME ZONE 'UTC')), '[]'::json) AS window`;
  return {
    totalVends: Number(row?.total ?? 0),
    lastSuccessfulAt: row?.lastMs == null ? null : new Date(Number(row.lastMs)),
    window: (row?.window ?? []).map((v) => ({
      amountKobo: Number(v.a),
      vendedAt: new Date(Number(v.t)),
      vendStatus: v.s === 'SUCCESSFUL' ? 'SUCCESSFUL' : 'FAILED',
    })),
  };
}

/** The engine's feature values for a meter (§2), from its vend history as it is now. */
export function buildScoringRequest(
  meterToken: string,
  meterStatus: string,
  history: VendHistory,
  hasActiveObligation: boolean,
  now: Date = new Date()
): ScoringRequest {
  const m = computeVendMetrics(history.window, now);
  const total = Math.max(history.totalVends, m.vendCountLast60Days);
  // Days since the latest successful vend EVER, not just within the window.
  // Same rounding as the window figure (a vend earlier today is 0 or 1 day).
  const days =
    total === 0 || history.lastSuccessfulAt == null
      ? null
      : Math.max(0, Math.ceil((now.getTime() - history.lastSuccessfulAt.getTime()) / MS_PER_DAY));
  return {
    meter_id: meterToken,
    meter_status: meterStatus,
    total_vends: total,
    vend_count_last_60_days: m.vendCountLast60Days,
    days_since_last_vend: days,
    median_vend_amount: m.medianVendAmountKobo / 100,
    vend_amount_volatility: m.vendAmountVolatility,
    inter_vend_variance: m.interVendVarianceDays,
    failed_vend_ratio: m.failedVendRatio,
    has_active_obligation: hasActiveObligation,
  };
}

/**
 * The engine's rules for the values (handoff §5). The engine also rejects
 * these (HTTP 422); checking first keeps a bad request from leaving us, and
 * says which rule failed. Returns the broken rules (empty = valid).
 */
export function featureProblems(r: ScoringRequest): string[] {
  const problems: string[] = [];
  const numeric: (keyof ScoringRequest)[] = [
    'total_vends', 'vend_count_last_60_days', 'median_vend_amount', 'vend_amount_volatility', 'inter_vend_variance', 'failed_vend_ratio',
  ];
  for (const k of numeric) {
    if (typeof r[k] !== 'number' || !Number.isFinite(r[k] as number)) problems.push(`${k} is not a finite number`);
  }
  if (r.days_since_last_vend !== null && (typeof r.days_since_last_vend !== 'number' || !Number.isFinite(r.days_since_last_vend))) {
    problems.push('days_since_last_vend is not a finite number or null');
  }
  if (typeof r.has_active_obligation !== 'boolean') problems.push('has_active_obligation is not a boolean');
  if (problems.length) return problems;

  if (r.vend_count_last_60_days > r.total_vends) problems.push('vend_count_last_60_days exceeds total_vends');
  if (r.total_vends === 0) {
    if (r.vend_count_last_60_days !== 0) problems.push('vend_count_last_60_days must be 0 when total_vends is 0');
    if (r.days_since_last_vend !== null) problems.push('days_since_last_vend must be null when total_vends is 0');
  } else if (r.days_since_last_vend === null) {
    problems.push('days_since_last_vend is required when total_vends is positive');
  }
  if (r.vend_count_last_60_days > 0 && r.days_since_last_vend !== null && r.days_since_last_vend > METRICS_WINDOW_DAYS) {
    problems.push(`days_since_last_vend exceeds ${METRICS_WINDOW_DAYS} although there are recent vends`);
  }
  if (r.failed_vend_ratio < 0 || r.failed_vend_ratio > 100) problems.push('failed_vend_ratio must be from 0 through 100');
  return problems;
}

/** What one call to the engine came back with (handoff §3, §4). */
export type EngineOutcome =
  | { kind: 'decision'; httpStatus: 200; correlationId: string | null; body: any }
  | { kind: 'failure'; failure: EngineFailure; httpStatus: number | null; correlationId: string | null; body: unknown; message: string };

/**
 * Why the engine gave no decision. None of these is a credit decision: the
 * advance is never approved, and the DecisionLog records `error`.
 *   unavailable  timeout, network error, 5xx: a retry may work
 *   auth         401/403: the service token is wrong or missing (settings)
 *   rejected     413/422/other 4xx: our request was refused (our bug)
 *   bad_response 2xx that is not a decision
 */
export type EngineFailure = 'unavailable' | 'auth' | 'rejected' | 'bad_response';

/** HTTP status → failure kind. */
export function failureFor(status: number): EngineFailure {
  if (status === 401 || status === 403) return 'auth';
  if (status >= 400 && status < 500) return 'rejected';
  return 'unavailable';
}

/** The service token, sent as X-Monsera-Service-Token (handoff §1). */
function serviceToken(): string | undefined {
  return process.env.MONSERA_SERVICE_TOKEN || process.env.SCORING_ENGINE_SECRET || undefined;
}

/**
 * POST /decision. Sends the service token and our correlation id (the
 * decision id, so the engine's logs and our DecisionLog share one key), and
 * reads back the engine's correlation id. Never throws.
 */
export async function callScoringEngine(request: ScoringRequest, correlationId: string, timeoutMs: number): Promise<EngineOutcome> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Correlation-ID': correlationId };
  const token = serviceToken();
  if (token) headers['X-Monsera-Service-Token'] = token;

  let response: Response;
  try {
    response = await fetch(`${process.env.SCORING_ENGINE_URL}/decision`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers,
      body: JSON.stringify(request),
    });
  } catch (error: any) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      kind: 'failure', failure: 'unavailable', httpStatus: null, correlationId: null, body: null,
      message: timedOut ? `timed out after ${timeoutMs}ms` : String(error?.message ?? error),
    };
  }

  const engineCorrelationId = response.headers?.get?.('x-correlation-id') ?? null;
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    return {
      kind: 'failure', failure: failureFor(response.status), httpStatus: response.status, correlationId: engineCorrelationId, body,
      message: `HTTP ${response.status}`,
    };
  }
  if (body === null || typeof body !== 'object' || typeof (body as any).eligible !== 'boolean') {
    return {
      kind: 'failure', failure: 'bad_response', httpStatus: response.status, correlationId: engineCorrelationId, body,
      message: `HTTP ${response.status} without a decision`,
    };
  }
  return { kind: 'decision', httpStatus: 200, correlationId: engineCorrelationId, body };
}

/** What the caller is told when the engine gave no decision. */
export function failureReason(failure: EngineFailure): { reason: string; retryable: boolean } {
  return failure === 'unavailable'
    ? { reason: 'Scoring service unavailable. Please retry.', retryable: true }
    : { reason: 'Eligibility check unavailable. Please try again later.', retryable: false };
}

/** The engine's exchange as stored on the DecisionLog row (handoff §6). */
export function engineRecord(outcome: EngineOutcome, sentCorrelationId: string): Prisma.InputJsonValue {
  return {
    correlationIdSent: sentCorrelationId,
    correlationIdReturned: outcome.correlationId,
    httpStatus: outcome.httpStatus,
    ...(outcome.kind === 'failure' ? { failure: outcome.failure, message: outcome.message } : {}),
    body: (outcome.body ?? null) as Prisma.InputJsonValue,
  } as Prisma.InputJsonValue;
}
