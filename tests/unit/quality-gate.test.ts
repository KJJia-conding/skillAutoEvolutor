import { describe, expect, it } from 'vitest';
import { check } from '../../src/stages/quality-gate.js';
import type { Config } from '../../src/core/config.js';
import type { EvalResult } from '../../src/types/version.js';

function makeCfg(overrides: Partial<{
  new_case: number;
  regression: number;
  delta: number;
}> = {}): Config {
  return {
    quality_gate: {
      pass_rates: {
        new_case: overrides.new_case ?? 0.85,
        regression: overrides.regression ?? 0.9,
        delta: overrides.delta ?? 0.1,
      },
      max_retries: 3,
    },
  } as unknown as Config;
}

function makeResult(overrides: Partial<EvalResult> = {}): EvalResult {
  return {
    newCasePassRate: 1,
    regressionPassRate: 1,
    delta: 0.5,
    failedCaseIds: [],
    ...overrides,
  };
}

describe('quality-gate — three thresholds', () => {
  it('all three pass → passed=true, no failure', () => {
    const r = check(makeResult(), makeCfg());
    expect(r.passed).toBe(true);
    expect(r.failure).toBeUndefined();
  });

  it('new_case below threshold → failure with reason', () => {
    const r = check(makeResult({ newCasePassRate: 0.7 }), makeCfg());
    expect(r.passed).toBe(false);
    expect(r.failure?.reason).toMatch(/new_case_pass_rate 0\.700 < 0\.850/);
  });

  it('regression below threshold → failure', () => {
    const r = check(makeResult({ regressionPassRate: 0.8 }), makeCfg());
    expect(r.passed).toBe(false);
    expect(r.failure?.reason).toMatch(/regression_pass_rate 0\.800 < 0\.900/);
  });

  it('delta below threshold → failure', () => {
    const r = check(makeResult({ delta: 0.05 }), makeCfg());
    expect(r.passed).toBe(false);
    expect(r.failure?.reason).toMatch(/delta 0\.050 < 0\.100/);
  });

  it('multiple failures concatenated with "; "', () => {
    const r = check(
      makeResult({ newCasePassRate: 0.5, regressionPassRate: 0.5, delta: -0.1 }),
      makeCfg(),
    );
    expect(r.passed).toBe(false);
    const reasons = r.failure?.reason.split('; ') ?? [];
    expect(reasons).toHaveLength(3);
  });

  it('boundary equality is treated as pass (closed interval)', () => {
    const r = check(
      makeResult({
        newCasePassRate: 0.85,
        regressionPassRate: 0.9,
        delta: 0.1,
      }),
      makeCfg(),
    );
    expect(r.passed).toBe(true);
  });

  it('failure carries failedCaseIds verbatim', () => {
    const r = check(
      makeResult({ newCasePassRate: 0, failedCaseIds: ['c1', 'c2'] }),
      makeCfg(),
    );
    expect(r.passed).toBe(false);
    expect(r.failure?.failedCaseIds).toEqual(['c1', 'c2']);
  });

  it('attemptedAt is a valid ISO timestamp', () => {
    const r = check(makeResult({ delta: 0 }), makeCfg());
    expect(r.failure?.attemptedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('respects custom thresholds', () => {
    const r = check(
      makeResult({ newCasePassRate: 0.6 }),
      makeCfg({ new_case: 0.5 }),
    );
    expect(r.passed).toBe(true);
  });
});
