import { describe, expect, it } from 'vitest';
import {
  NoAcceptedSkillError,
  finalize,
  violationsToDelta,
} from '../../src/stages/finalize.js';
import type { VersionRecord } from '../../src/types/version.js';
import type { Violation } from '../../src/types/audit.js';

function makeRecord(overrides: {
  iteration: number;
  passedRatio?: number; // 0..1
  trialCount?: number;
  tokens?: number;
  warnings?: number;
  bodyTag?: string;
}): VersionRecord {
  const trialCount = overrides.trialCount ?? 4;
  const passedCount = Math.round((overrides.passedRatio ?? 1) * trialCount);
  const trials = Array.from({ length: trialCount }, (_, i) => ({
    strategyId: `s-${i}`,
    trace: {
      strategyId: `s-${i}`,
      toolCalls: [],
      intermediateResults: [],
      finalOutput: '',
      tokensUsed: 0,
      turns: 0,
      wallClockSeconds: 0,
    },
    reward: i < passedCount ? 1 : 0,
    passed: i < passedCount,
    tokensUsed: 0,
    turns: 0,
    wallClockSeconds: 0,
  }));
  const violations: Violation[] = Array.from(
    { length: overrides.warnings ?? 0 },
    (_, i) => ({
      checkId: i + 1,
      checkName: `Check${i + 1}`,
      severity: 'warning',
      detail: 'd',
      fixHint: 'f',
    }),
  );
  return {
    iteration: overrides.iteration,
    skillSnapshot: {
      name: `s-${overrides.bodyTag ?? overrides.iteration}`,
      description: 'd',
      body: '# T\n',
      scripts: {},
      references: {},
      sourceDir: '/x',
    },
    trialResults: trials,
    auditResult: { passed: violations.length === 0, violations },
    delta: {
      missingGuidance: [],
      misleadingGuidance: [],
      uncoveredPatterns: [],
      reusableCode: [],
      sourceTraceIds: [],
    },
    costUsd: 0,
    tokensUsed: overrides.tokens ?? 0,
    wallClockSeconds: 0,
  };
}

describe('finalize — finalize()', () => {
  it('throws NoAcceptedSkillError for empty input', () => {
    expect(() => finalize([])).toThrowError(NoAcceptedSkillError);
  });

  it('chooses higher passRate over lower', () => {
    const r = finalize([
      makeRecord({ iteration: 0, passedRatio: 0.5 }),
      makeRecord({ iteration: 1, passedRatio: 1 }),
    ]);
    expect(r.record.iteration).toBe(1);
  });

  it('breaks tie by smaller iteration index', () => {
    const r = finalize([
      makeRecord({ iteration: 1, passedRatio: 1, tokens: 100 }),
      makeRecord({ iteration: 0, passedRatio: 1, tokens: 100 }),
    ]);
    expect(r.record.iteration).toBe(0);
  });

  it('lower token cost beats equal passRate / equal warnings', () => {
    const r = finalize([
      makeRecord({ iteration: 0, passedRatio: 1, tokens: 1000 }),
      makeRecord({ iteration: 1, passedRatio: 1, tokens: 100 }),
    ]);
    expect(r.record.iteration).toBe(1);
  });

  it('fewer warnings beats equal passRate / equal cost', () => {
    const r = finalize([
      makeRecord({ iteration: 0, passedRatio: 1, tokens: 100, warnings: 5 }),
      makeRecord({ iteration: 1, passedRatio: 1, tokens: 100, warnings: 0 }),
    ]);
    expect(r.record.iteration).toBe(1);
  });

  it('returns per-iteration scores breakdown', () => {
    const r = finalize([
      makeRecord({ iteration: 0, passedRatio: 1 }),
      makeRecord({ iteration: 1, passedRatio: 0.5 }),
    ]);
    expect(r.scores).toHaveLength(2);
    expect(r.scores[0]?.breakdown.raw.totalTrials).toBe(4);
    expect(r.scores[0]?.breakdown.passRate).toBeCloseTo(1);
    expect(r.scores[1]?.breakdown.passRate).toBeCloseTo(0.5);
  });

  it('score formula uses 0.5*pass + 0.2*cost + 0.3*audit', () => {
    // 单条记录：passRate=1 / cost=normalized=0 (max即自身) / warnings=0 → score = 0.5*1 + 0.2*0 + 0.3*1 = 0.8
    const r = finalize([makeRecord({ iteration: 0, passedRatio: 1, tokens: 100 })]);
    expect(r.score).toBeCloseTo(0.8);
  });
});

describe('finalize — violationsToDelta()', () => {
  it('empty violations → empty Delta', () => {
    const d = violationsToDelta([]);
    expect(d.missingGuidance).toEqual([]);
    expect(d.uncoveredPatterns).toEqual([]);
    expect(d.reusableCode).toEqual([]);
  });

  it('critical violation → fixHint into missingGuidance, detail into uncoveredPatterns', () => {
    const v: Violation = {
      checkId: 1,
      checkName: 'Framing',
      severity: 'critical',
      detail: 'too vague',
      fixHint: 'add concrete examples',
    };
    const d = violationsToDelta([v]);
    expect(d.missingGuidance).toEqual(['[Framing] add concrete examples']);
    expect(d.uncoveredPatterns).toEqual(['[Framing] too vague']);
  });

  it('warning violation → detail into uncoveredPatterns only', () => {
    const v: Violation = {
      checkId: 5,
      checkName: 'Coverage',
      severity: 'warning',
      detail: 'pattern X missed',
      fixHint: '',
    };
    const d = violationsToDelta([v]);
    expect(d.missingGuidance).toEqual([]);
    expect(d.uncoveredPatterns).toEqual(['[Coverage] pattern X missed']);
    expect(d.reusableCode).toEqual([]);
  });

  it('ScriptBloat (2b) → reusableCode', () => {
    const v: Violation = {
      checkId: '2b',
      checkName: 'ScriptBloat',
      severity: 'warning',
      detail: 'redundant util',
      fixHint: '',
    };
    const d = violationsToDelta([v]);
    expect(d.reusableCode).toEqual(['[ScriptBloat] redundant util']);
    // ScriptBloat 不应同时出现在 uncoveredPatterns
    expect(d.uncoveredPatterns).toEqual([]);
  });

  it('ShapeBake (4) critical → reusableCode + missingGuidance, NOT in uncoveredPatterns', () => {
    const v: Violation = {
      checkId: 4,
      checkName: 'ShapeBake',
      severity: 'critical',
      detail: 'baked output table headers',
      fixHint: 'declare shape as constraints',
    };
    const d = violationsToDelta([v]);
    expect(d.reusableCode).toEqual(['[ShapeBake] baked output table headers']);
    expect(d.missingGuidance).toContain('[ShapeBake] declare shape as constraints');
    expect(d.uncoveredPatterns).toEqual([]); // 避重复
  });

  it('info severity (audit error) → ignored', () => {
    const v: Violation = {
      checkId: 1,
      checkName: 'Framing',
      severity: 'info',
      detail: 'audit error: timeout',
      fixHint: 'transient',
    };
    const d = violationsToDelta([v]);
    expect(d.missingGuidance).toEqual([]);
    expect(d.uncoveredPatterns).toEqual([]);
    expect(d.reusableCode).toEqual([]);
  });
});
