import fs from 'node:fs';
import path from 'node:path';
import { buildScoringRequest, featureProblems, failureFor, type ScoringRequest } from '@/lib/scoring-features';

const DAY = 86_400_000;
const now = new Date('2026-12-03T12:00:00.000Z');
const ago = (days: number) => new Date(now.getTime() - days * DAY);

const valid: ScoringRequest = {
  meter_id: 'M', meter_status: 'active', total_vends: 10, vend_count_last_60_days: 4, days_since_last_vend: 3,
  median_vend_amount: 3000, vend_amount_volatility: 20, inter_vend_variance: 4, failed_vend_ratio: 10, has_active_obligation: false,
};

describe('vend-metrics copy', () => {
  it('is identical to monsera-vend-ingestion/src/lib/vend/metrics.ts (below its header)', () => {
    const original = fs.readFileSync(path.join(__dirname, '../../../monsera-vend-ingestion/src/lib/vend/metrics.ts'), 'utf8');
    const copy = fs.readFileSync(path.join(__dirname, '../../src/lib/vend-metrics.ts'), 'utf8');
    expect(copy.split('\n').filter((l) => !l.startsWith('// ')).join('\n')).toBe(original.split('\n').filter((l) => !l.startsWith('// ')).join('\n'));
  });
});

describe('buildScoringRequest', () => {
  it('never vended: zero counts and days_since_last_vend null', () => {
    const r = buildScoringRequest('M', 'active', { totalVends: 0, lastSuccessfulAt: null, window: [] }, false, now);
    expect(r).toMatchObject({ total_vends: 0, vend_count_last_60_days: 0, days_since_last_vend: null, failed_vend_ratio: 0 });
    expect(featureProblems(r)).toEqual([]);
  });

  it('only failed vends: still never vended successfully', () => {
    const r = buildScoringRequest('M', 'active', { totalVends: 0, lastSuccessfulAt: null, window: [{ amountKobo: 1, vendedAt: ago(1), vendStatus: 'FAILED' }] }, false, now);
    expect(r).toMatchObject({ total_vends: 0, days_since_last_vend: null, failed_vend_ratio: 100 });
    expect(featureProblems(r)).toEqual([]);
  });

  it('last vend 90 days ago: the real number of days, and nothing recent', () => {
    const r = buildScoringRequest('M', 'active', { totalVends: 12, lastSuccessfulAt: ago(90), window: [] }, true, now);
    expect(r).toMatchObject({ total_vends: 12, vend_count_last_60_days: 0, days_since_last_vend: 90, median_vend_amount: 0, has_active_obligation: true });
    expect(featureProblems(r)).toEqual([]);
  });

  it('recent vends: window figures as the vend worker computes them, in naira', () => {
    const r = buildScoringRequest('M', 'active', {
      totalVends: 3,
      lastSuccessfulAt: ago(1.5),
      window: [
        { amountKobo: 200_000, vendedAt: ago(1.5), vendStatus: 'SUCCESSFUL' },
        { amountKobo: 500_000, vendedAt: ago(10), vendStatus: 'SUCCESSFUL' },
        { amountKobo: 300_000, vendedAt: ago(40), vendStatus: 'SUCCESSFUL' },
      ],
    }, false, now);
    expect(r).toMatchObject({ total_vends: 3, vend_count_last_60_days: 3, days_since_last_vend: 2, median_vend_amount: 3000 });
    expect(featureProblems(r)).toEqual([]);
  });

  it('a lifetime count behind the window (vends arriving meanwhile) is raised to match', () => {
    const r = buildScoringRequest('M', 'active', { totalVends: 1, lastSuccessfulAt: ago(1), window: [
      { amountKobo: 1, vendedAt: ago(1), vendStatus: 'SUCCESSFUL' }, { amountKobo: 1, vendedAt: ago(2), vendStatus: 'SUCCESSFUL' },
    ] }, false, now);
    expect(r.total_vends).toBe(2);
    expect(featureProblems(r)).toEqual([]);
  });
});

describe('featureProblems (handoff §5)', () => {
  it('accepts a valid request', () => expect(featureProblems(valid)).toEqual([]));

  it.each<[string, Partial<ScoringRequest>, RegExp]>([
    ['recent count above lifetime', { vend_count_last_60_days: 11 }, /exceeds total_vends/],
    ['no vends but recent count', { total_vends: 0, vend_count_last_60_days: 1, days_since_last_vend: null }, /must be 0 when total_vends is 0/],
    ['no vends but days given', { total_vends: 0, vend_count_last_60_days: 0, days_since_last_vend: 0 }, /must be null when total_vends is 0/],
    ['vends but no days', { days_since_last_vend: null }, /required when total_vends is positive/],
    ['recent vends but days over 60', { days_since_last_vend: 61 }, /exceeds 60/],
    ['failed ratio over 100', { failed_vend_ratio: 101 }, /0 through 100/],
    ['failed ratio negative', { failed_vend_ratio: -1 }, /0 through 100/],
    ['numeric string', { median_vend_amount: '3000' as any }, /not a finite number/],
    ['boolean number', { total_vends: true as any }, /not a finite number/],
    ['NaN', { vend_amount_volatility: NaN }, /not a finite number/],
    ['Infinity days', { days_since_last_vend: Infinity }, /not a finite number or null/],
  ])('rejects: %s', (_name, change, message) => {
    expect(featureProblems({ ...valid, ...change }).join('; ')).toMatch(message);
  });
});

describe('failureFor (handoff §3)', () => {
  it.each([[401, 'auth'], [403, 'auth'], [413, 'rejected'], [422, 'rejected'], [404, 'rejected'], [500, 'unavailable'], [502, 'unavailable'], [504, 'unavailable']])(
    'HTTP %i → %s', (status, kind) => expect(failureFor(status)).toBe(kind)
  );
});
