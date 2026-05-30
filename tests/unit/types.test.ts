import { describe, expect, it } from 'vitest';
import {
  AuditResultSchema,
  ChangeRequestSchema,
  ChangeTypeSchema,
  CRStatusSchema,
  DeltaSchema,
  EvalCaseSchema,
  EvalResultSchema,
  FailureDetailSchema,
  PipelineModeSchema,
  PipelineStateSchema,
  SkillSchema,
  StrategySchema,
  TaskContextSchema,
  ToolCallSchema,
  TraceSchema,
  TrialResultSchema,
  VersionRecordSchema,
  ViolationSchema,
  ViolationSeveritySchema,
} from '../../src/types/index.js';

describe('types — enums', () => {
  it('CRStatus accepts known values', () => {
    expect(CRStatusSchema.parse('processing')).toBe('processing');
    expect(CRStatusSchema.parse('iterating')).toBe('iterating');
    expect(CRStatusSchema.parse('push_failed')).toBe('push_failed');
  });

  it('CRStatus rejects unknown values', () => {
    expect(() => CRStatusSchema.parse('done')).toThrow();
  });

  it('ChangeType accepts the four routes', () => {
    for (const t of ['fix_output', 'adjust_trigger', 'enhance_rule', 'add_rule']) {
      expect(ChangeTypeSchema.parse(t)).toBe(t);
    }
  });

  it('ChangeType rejects camelCase variants', () => {
    expect(() => ChangeTypeSchema.parse('fixOutput')).toThrow();
  });

  it('ViolationSeverity rejects arbitrary strings', () => {
    expect(ViolationSeveritySchema.parse('critical')).toBe('critical');
    expect(() => ViolationSeveritySchema.parse('catastrophic')).toThrow();
  });

  it('PipelineMode is the closed set linear|iterative|bootstrap', () => {
    expect(PipelineModeSchema.parse('linear')).toBe('linear');
    expect(() => PipelineModeSchema.parse('mixed')).toThrow();
  });
});

describe('types — ChangeRequest', () => {
  const valid = {
    id: 'cr-001',
    skill: 'pr-reviewer',
    intent: '审核 PR 描述质量',
    change_type: 'enhance_rule' as const,
    target_files: ['SKILL.md'],
    sample_inputs: ['Sample PR 1'],
  };

  it('parses a complete payload', () => {
    expect(ChangeRequestSchema.parse(valid)).toEqual(valid);
  });

  it('defaults target_files / sample_inputs to []', () => {
    const minimal = {
      id: 'cr-002',
      skill: 'x',
      intent: 'y',
      change_type: 'fix_output' as const,
    };
    const parsed = ChangeRequestSchema.parse(minimal);
    expect(parsed.target_files).toEqual([]);
    expect(parsed.sample_inputs).toEqual([]);
  });

  it('rejects empty id', () => {
    expect(() => ChangeRequestSchema.parse({ ...valid, id: '' })).toThrow();
  });

  it('rejects unknown change_type', () => {
    expect(() =>
      ChangeRequestSchema.parse({ ...valid, change_type: 'rewrite' }),
    ).toThrow();
  });
});

describe('types — Skill / TaskContext', () => {
  const skill = {
    name: 'pr-reviewer',
    description: 'reviews PR descriptions',
    body: '# Skill body',
    scripts: { 'foo.ts': 'export const x = 1;' },
    references: { 'guide.md': '...' },
    sourceDir: '/skills/pr-reviewer',
  };

  it('parses a Skill happy path', () => {
    expect(SkillSchema.parse(skill)).toEqual(skill);
  });

  it('rejects Skill with missing required field', () => {
    const { name: _name, ...rest } = skill;
    expect(() => SkillSchema.parse(rest)).toThrow();
  });

  it('TaskContext requires non-empty skillName', () => {
    expect(() =>
      TaskContextSchema.parse({
        skillName: '',
        skillDir: '/x',
        changeType: 'enhance_rule',
        instruction: 'i',
        evalDir: '/e',
        trainEvalSet: {},
        testEvalSet: {},
      }),
    ).toThrow();
  });

  it('TaskContext accepts unknown for evalSet shapes', () => {
    const ctx = TaskContextSchema.parse({
      skillName: 'x',
      skillDir: '/x',
      changeType: 'add_rule',
      instruction: 'do it',
      evalDir: '/e',
      trainEvalSet: { cases: [] },
      testEvalSet: null,
    });
    expect(ctx.skillName).toBe('x');
  });
});

describe('types — Strategy / Trace / TrialResult', () => {
  const strategy = {
    id: 's-1',
    approach: 'tool-heavy',
    toolPreference: 'grep,read',
    abstractionLevel: 'concrete',
    focusArea: 'edge cases',
  };

  it('parses Strategy', () => {
    expect(StrategySchema.parse(strategy)).toEqual(strategy);
  });

  it('Strategy rejects empty id', () => {
    expect(() => StrategySchema.parse({ ...strategy, id: '' })).toThrow();
  });

  it('Trace fills defaults for optional arrays / counters', () => {
    const t = TraceSchema.parse({ strategyId: 's-1' });
    expect(t.toolCalls).toEqual([]);
    expect(t.intermediateResults).toEqual([]);
    expect(t.finalOutput).toBe('');
    expect(t.tokensUsed).toBe(0);
    expect(t.turns).toBe(0);
    expect(t.wallClockSeconds).toBe(0);
  });

  it('ToolCall rejects non-numeric timestamp', () => {
    expect(() =>
      ToolCallSchema.parse({
        tool: 'Read',
        input: 'foo',
        output: 'bar',
        timestamp: 'now',
      }),
    ).toThrow();
  });

  it('TrialResult requires explicit reward / passed', () => {
    const ok = TrialResultSchema.parse({
      strategyId: 's-1',
      trace: { strategyId: 's-1' },
      reward: 0.7,
      passed: true,
      tokensUsed: 1000,
      turns: 5,
      wallClockSeconds: 12.5,
    });
    expect(ok.passed).toBe(true);

    expect(() =>
      TrialResultSchema.parse({
        strategyId: 's-1',
        trace: { strategyId: 's-1' },
        // reward missing
        passed: true,
        tokensUsed: 0,
        turns: 0,
        wallClockSeconds: 0,
      }),
    ).toThrow();
  });
});

describe('types — Delta', () => {
  it('parses with all four buckets', () => {
    const d = DeltaSchema.parse({
      missingGuidance: ['m1'],
      misleadingGuidance: ['x'],
      uncoveredPatterns: ['p'],
      reusableCode: ['code'],
      sourceTraceIds: ['t-1'],
    });
    expect(d.missingGuidance).toEqual(['m1']);
  });

  it('defaults all arrays to []', () => {
    const d = DeltaSchema.parse({});
    expect(d).toEqual({
      missingGuidance: [],
      misleadingGuidance: [],
      uncoveredPatterns: [],
      reusableCode: [],
      sourceTraceIds: [],
    });
  });

  it('rejects non-array missingGuidance', () => {
    expect(() => DeltaSchema.parse({ missingGuidance: 'oops' })).toThrow();
  });
});

describe('types — Violation / AuditResult', () => {
  const v = {
    checkId: 1,
    checkName: 'Framing',
    severity: 'critical' as const,
    detail: 'too vague',
    fixHint: 'be specific',
  };

  it('Violation accepts numeric and string checkId', () => {
    expect(ViolationSchema.parse(v).checkId).toBe(1);
    expect(ViolationSchema.parse({ ...v, checkId: '2b' }).checkId).toBe('2b');
  });

  it('Violation rejects unknown severity', () => {
    expect(() => ViolationSchema.parse({ ...v, severity: 'nuke' })).toThrow();
  });

  it('AuditResult passed=false with violations', () => {
    const r = AuditResultSchema.parse({ passed: false, violations: [v] });
    expect(r.passed).toBe(false);
    expect(r.violations).toHaveLength(1);
  });

  it('AuditResult violations defaults to []', () => {
    const r = AuditResultSchema.parse({ passed: true });
    expect(r.violations).toEqual([]);
  });
});

describe('types — VersionRecord / EvalResult / FailureDetail / EvalCase', () => {
  it('EvalResult enforces 0..1 pass rates', () => {
    expect(() =>
      EvalResultSchema.parse({
        newCasePassRate: 1.2,
        regressionPassRate: 0.9,
        delta: 0.1,
      }),
    ).toThrow();

    const ok = EvalResultSchema.parse({
      newCasePassRate: 0.9,
      regressionPassRate: 0.95,
      delta: 0.15,
    });
    expect(ok.failedCaseIds).toEqual([]);
  });

  it('FailureDetail parses with empty defaults', () => {
    const f = FailureDetailSchema.parse({
      reason: 'delta below threshold',
      attemptedAt: '2026-05-30T12:00:00Z',
    });
    expect(f.failedCaseIds).toEqual([]);
    expect(f.expectedVsActual).toEqual([]);
  });

  it('EvalCase only requires query', () => {
    const c = EvalCaseSchema.parse({ query: 'review this PR' });
    expect(c.query).toBe('review this PR');
    expect(c.shouldTrigger).toBeUndefined();
  });

  it('VersionRecord round-trips a minimal record', () => {
    const rec = VersionRecordSchema.parse({
      iteration: 0,
      skillSnapshot: {
        name: 'x',
        description: 'd',
        body: 'b',
        scripts: {},
        references: {},
        sourceDir: '/x',
      },
      trialResults: [],
      auditResult: { passed: true, violations: [] },
      delta: {},
    });
    expect(rec.iteration).toBe(0);
    expect(rec.costUsd).toBe(0);
    expect(rec.tokensUsed).toBe(0);
  });
});

describe('types — PipelineState', () => {
  const cr = {
    id: 'cr-1',
    skill: 's',
    intent: 'do it',
    change_type: 'enhance_rule' as const,
    target_files: [],
    sample_inputs: [],
  };

  it('parses minimum required state', () => {
    const s = PipelineStateSchema.parse({
      crId: 'cr-1',
      cr,
      status: 'pending',
      startedAt: '2026-05-30T12:00:00Z',
      updatedAt: '2026-05-30T12:00:00Z',
      runId: 'run-cr-1',
    });
    expect(s.retryCount).toBe(0);
    expect(s.failureHistory).toEqual([]);
    expect(s.pipelineMode).toBe('linear');
    expect(s.acceptedVersions).toEqual([]);
    expect(s.evalResult).toBeNull();
  });

  it('rejects empty crId / runId', () => {
    expect(() =>
      PipelineStateSchema.parse({
        crId: '',
        cr,
        status: 'pending',
        startedAt: '',
        updatedAt: '',
        runId: '',
      }),
    ).toThrow();
  });

  it('accepts iterative-mode state with acceptedVersions', () => {
    const s = PipelineStateSchema.parse({
      crId: 'cr-2',
      cr,
      status: 'iterating',
      startedAt: 't',
      updatedAt: 't',
      runId: 'cr-2',
      pipelineMode: 'iterative',
      currentIteration: 1,
      acceptedVersions: ['runs/cr-2/iter-1/06_version_record.json'],
      iterationCostUsd: 0.42,
    });
    expect(s.pipelineMode).toBe('iterative');
    expect(s.currentIteration).toBe(1);
  });
});
