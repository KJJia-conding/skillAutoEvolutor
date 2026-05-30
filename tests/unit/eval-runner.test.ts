import { describe, expect, it, vi } from 'vitest';
import {
  EvalTimeoutError,
  runFullEval,
  runOutputEvals,
  runTriggerEvals,
} from '../../src/stages/eval-runner.js';
import type { IClaudeCli } from '../../src/core/claude-cli.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { EvalCase } from '../../src/types/version.js';

// ---- stubs ----

function makeStubCli(
  responder: (q: string, withSkill: boolean) => { triggered: boolean; text: string },
): IClaudeCli {
  return {
    async run(opts) {
      const r = responder(opts.query, opts.skillDir !== undefined);
      return {
        triggered: r.triggered,
        events: [],
        text: r.text,
        exitCode: 0,
        wallClockSeconds: 0.01,
        timedOut: false,
      };
    },
  };
}

function makeStubLlm(verdict: 'PASS' | 'FAIL' | ((output: string) => 'PASS' | 'FAIL')): LlmClient {
  const callIsolated = vi.fn(async (opts: { user: string }) => {
    let v: 'PASS' | 'FAIL';
    if (typeof verdict === 'function') {
      const m = /# Output\n([\s\S]*?)\n\n# Assertions/.exec(opts.user);
      v = verdict(m?.[1] ?? '');
    } else v = verdict;
    return {
      text: v,
      inputTokens: 1,
      outputTokens: 1,
      model: 'sonnet',
      stopReason: 'end_turn',
    };
  });
  return { callIsolated } as unknown as LlmClient;
}

// ---- runTriggerEvals ----

describe('eval-runner — runTriggerEvals', () => {
  it('shouldTrigger=true case: passes when any of N runs triggers', async () => {
    let i = 0;
    const cli = makeStubCli(() => {
      i++;
      // first run miss, second hit, third hit
      return { triggered: i >= 2, text: '' };
    });
    const cases: EvalCase[] = [{ id: 'c1', query: 'q1', shouldTrigger: true }];
    const r = await runTriggerEvals({
      cli,
      cases,
      skillDir: '/skill',
      projectRoot: '/proj',
      runsPerQuery: 3,
    });
    expect(r.passRate).toBe(1);
    expect(r.cases[0]?.passed).toBe(true);
  });

  it('shouldTrigger=false case: passes only if no run triggers', async () => {
    const cli = makeStubCli(() => ({ triggered: false, text: '' }));
    const cases: EvalCase[] = [{ id: 'n1', query: 'q', shouldTrigger: false }];
    const r = await runTriggerEvals({
      cli,
      cases,
      skillDir: '/skill',
      projectRoot: '/proj',
      runsPerQuery: 2,
    });
    expect(r.passRate).toBe(1);
  });

  it('shouldTrigger=false case fails if any run fires', async () => {
    let i = 0;
    const cli = makeStubCli(() => {
      i++;
      return { triggered: i === 2, text: '' };
    });
    const cases: EvalCase[] = [{ id: 'n2', query: 'q', shouldTrigger: false }];
    const r = await runTriggerEvals({
      cli,
      cases,
      skillDir: '/skill',
      projectRoot: '/proj',
      runsPerQuery: 3,
    });
    expect(r.passRate).toBe(0);
  });

  it('skips cases without shouldTrigger field', async () => {
    const cli = makeStubCli(() => ({ triggered: true, text: '' }));
    const cases: EvalCase[] = [{ id: 'no-trigger-flag', query: 'q' }];
    const r = await runTriggerEvals({
      cli,
      cases,
      skillDir: '/skill',
      projectRoot: '/proj',
    });
    expect(r.passRate).toBe(1); // empty effective set → 1.0
    expect(r.cases).toHaveLength(0);
  });
});

// ---- runOutputEvals ----

describe('eval-runner — runOutputEvals', () => {
  it('parallel with/without runs and computes delta', async () => {
    const cli = makeStubCli((_q, withSkill) => ({
      triggered: withSkill,
      text: withSkill ? 'GOOD ANSWER' : 'bad',
    }));
    const llm = makeStubLlm((output) =>
      output.includes('GOOD') ? 'PASS' : 'FAIL',
    );
    const cases: EvalCase[] = [
      { id: 'r1', query: 'q1', assertions: [{ kind: 'contains_text', value: 'GOOD' }] },
      { id: 'r2', query: 'q2', assertions: [{ kind: 'contains_text', value: 'GOOD' }] },
    ];
    const r = await runOutputEvals({
      cli,
      llm,
      cases,
      skillDir: '/skill',
      projectRoot: '/proj',
    });
    expect(r.withSkillPassRate).toBe(1);
    expect(r.withoutSkillPassRate).toBe(0);
    expect(r.delta).toBe(1);
  });

  it('empty cases short-circuits to delta=0', async () => {
    const cli = makeStubCli(() => ({ triggered: false, text: '' }));
    const llm = makeStubLlm('PASS');
    const r = await runOutputEvals({
      cli,
      llm,
      cases: [],
      skillDir: '/skill',
      projectRoot: '/proj',
    });
    expect(r.delta).toBe(0);
    expect(r.withSkillPassRate).toBe(1);
  });

  it('falls back to "non-empty + non-error" when assertions absent', async () => {
    // 当 assertions 缺省时不应调 LLM；让 LLM 抛错以验证未被调用。
    const cli = makeStubCli((_q, withSkill) => ({
      triggered: withSkill,
      text: withSkill ? 'OK output' : '',
    }));
    const llm = {
      callIsolated: vi.fn(async () => {
        throw new Error('should not be called');
      }),
    } as unknown as LlmClient;
    const cases: EvalCase[] = [{ id: 'a', query: 'q' }];
    const r = await runOutputEvals({
      cli,
      llm,
      cases,
      skillDir: '/skill',
      projectRoot: '/proj',
    });
    expect(r.withSkillPassRate).toBe(1);
    expect(r.withoutSkillPassRate).toBe(0); // empty output → fail
    expect(r.delta).toBe(1);
  });
});

// ---- runFullEval ----

describe('eval-runner — runFullEval', () => {
  it('phase1 short-circuits when below threshold', async () => {
    const cli = makeStubCli(() => ({ triggered: false, text: '' }));
    const llm = makeStubLlm('PASS');
    const result = await runFullEval({
      cli,
      llm,
      skillDir: '/skill',
      projectRoot: '/proj',
      newCases: [{ id: 'n', query: 'q', shouldTrigger: true }],
      regressionCases: [{ id: 'r', query: 'q' }],
      newCasePassThreshold: 0.85,
    });
    expect(result.newCasePassRate).toBe(0);
    expect(result.regressionPassRate).toBe(0);
    expect(result.delta).toBe(0);
    expect(result.failedCaseIds).toContain('n');
  });

  it('phase1 passes then phase2 runs and returns delta', async () => {
    const cli = makeStubCli((_q, withSkill) => ({
      triggered: withSkill,
      text: withSkill ? 'OK' : 'bad',
    }));
    const llm = makeStubLlm('PASS'); // 让 grader 全过；用空 assertions 走 fallback
    const result = await runFullEval({
      cli,
      llm,
      skillDir: '/skill',
      projectRoot: '/proj',
      newCases: [{ id: 'n', query: 'q', shouldTrigger: true }],
      regressionCases: [{ id: 'r', query: 'q' }],
      newCasePassThreshold: 0.85,
      runsPerQuery: 1,
    });
    expect(result.newCasePassRate).toBe(1);
    expect(result.regressionPassRate).toBe(1);
    // without_skill 的 text 是 'bad'，fallback 通过（非空且不以 error 开头）
    expect(result.regressionPassRate - result.delta).toBe(1);
  });

  it('throws EvalTimeoutError when overall deadline exceeded between phases', async () => {
    const cli = {
      async run() {
        await new Promise((res) => setTimeout(res, 30));
        return {
          triggered: true,
          events: [],
          text: '',
          exitCode: 0,
          wallClockSeconds: 0.03,
          timedOut: false,
        };
      },
    } as IClaudeCli;
    const llm = makeStubLlm('PASS');
    await expect(
      runFullEval({
        cli,
        llm,
        skillDir: '/skill',
        projectRoot: '/proj',
        newCases: [{ id: 'n', query: 'q', shouldTrigger: true }],
        regressionCases: [{ id: 'r', query: 'q' }],
        newCasePassThreshold: 0.85,
        runsPerQuery: 3,
        timeoutMs: 50,
      }),
    ).rejects.toBeInstanceOf(EvalTimeoutError);
  });
});
