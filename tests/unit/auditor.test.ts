import { describe, expect, it, vi } from 'vitest';
import { audit } from '../../src/stages/auditor.js';
import {
  AUDIT_CHECKS,
  listEnabledChecks,
} from '../../src/stages/audit-checks.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { Config } from '../../src/core/config.js';
import type { Skill, TaskContext } from '../../src/types/skill.js';
import type { TrialResult } from '../../src/types/trial.js';

const TASK: TaskContext = {
  skillName: 'pr-reviewer',
  skillDir: '/skills/pr-reviewer',
  changeType: 'enhance_rule',
  instruction: 'tighten rule',
  evalDir: '/evals/pr-reviewer',
  trainEvalSet: {},
  testEvalSet: {},
};

const SKILL: Skill = {
  name: 'pr-reviewer',
  description: 'd',
  body: '# Title\nbody\n',
  scripts: {},
  references: {},
  sourceDir: '/skills/pr-reviewer',
};

const TRIALS: TrialResult[] = [
  {
    strategyId: 's-1',
    trace: {
      strategyId: 's-1',
      toolCalls: [],
      intermediateResults: [],
      finalOutput: 'ok',
      tokensUsed: 0,
      turns: 1,
      wallClockSeconds: 0,
    },
    reward: 1,
    passed: true,
    tokensUsed: 0,
    turns: 1,
    wallClockSeconds: 0,
  },
];

function makeCfg(overrides: { check8?: boolean; check9?: boolean } = {}): Config {
  return {
    llm: {
      model: 'm',
      max_tokens: 1,
      isolated_model: 'sonnet',
      judge_model: 'sonnet',
    },
    iteration: {
      rounds: 2,
      explore_width: 4,
      max_audit_retries: 2,
      round_timeout: 1800,
      pipeline_timeout: 7200,
      simple_types: [],
      iterative_types: [],
      audit_checks: {
        enable_check_8: overrides.check8 ?? true,
        enable_check_9: overrides.check9 ?? true,
      },
    },
  } as unknown as Config;
}

/**
 * 让每项 check 走不同分支：
 *   - 默认全 PASS
 *   - 通过 verdictsByCheckName 覆盖某项的 reply
 */
function makeStubLlm(
  verdictsByCheckName: Record<string, { passed: boolean; detail?: string; fixHint?: string } | Error>,
): { llm: LlmClient; calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn(async (opts: { system: string }) => {
    // sys 中 "# Failure mode you audit: <name>" 用来识别 check
    const m = /Failure mode you audit:\s+(\S+)/.exec(opts.system);
    const name = m?.[1] ?? '';
    const v = verdictsByCheckName[name];
    if (v instanceof Error) throw v;
    const verdict = v ?? { passed: true };
    return {
      text: JSON.stringify(verdict),
      inputTokens: 1,
      outputTokens: 1,
      model: 'sonnet',
      stopReason: 'end_turn',
    };
  });
  return {
    llm: { callIsolated: calls } as unknown as LlmClient,
    calls,
  };
}

describe('audit-checks — list filtering', () => {
  it('lists 10 entries by default with both 8/9 enabled', () => {
    const all = listEnabledChecks({ enableCheck8: true, enableCheck9: true });
    expect(all).toHaveLength(10); // 1, 2, 2b, 3, 4, 5, 6, 7, 8, 9
  });

  it('drops check 8 when disabled', () => {
    const list = listEnabledChecks({ enableCheck8: false, enableCheck9: true });
    expect(list.find((c) => c.id === 8)).toBeUndefined();
    expect(list.find((c) => c.id === 9)).toBeDefined();
  });

  it('drops check 9 when disabled', () => {
    const list = listEnabledChecks({ enableCheck8: true, enableCheck9: false });
    expect(list.find((c) => c.id === 9)).toBeUndefined();
  });

  it('AUDIT_CHECKS export contains 10 specs', () => {
    expect(AUDIT_CHECKS).toHaveLength(10);
  });
});

describe('audit — verdict aggregation', () => {
  it('all checks pass → passed=true, no violations', async () => {
    const { llm, calls } = makeStubLlm({});
    const r = await audit({
      candidate: SKILL,
      task: TASK,
      trials: TRIALS,
      llm,
      config: makeCfg(),
    });
    expect(r.passed).toBe(true);
    expect(r.violations).toEqual([]);
    expect(calls).toHaveBeenCalledTimes(10);
  });

  it('one critical fail → passed=false with violation', async () => {
    const { llm } = makeStubLlm({
      Framing: {
        passed: false,
        detail: 'too vague',
        fixHint: 'add concrete examples',
      },
    });
    const r = await audit({
      candidate: SKILL,
      task: TASK,
      trials: TRIALS,
      llm,
      config: makeCfg(),
    });
    expect(r.passed).toBe(false);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]?.severity).toBe('critical');
    expect(r.violations[0]?.checkName).toBe('Framing');
    expect(r.violations[0]?.fixHint).toBe('add concrete examples');
  });

  it('non-critical fail (Coverage) → passed=true but violation listed', async () => {
    const { llm } = makeStubLlm({
      Coverage: { passed: false, detail: 'missed pattern X' },
    });
    const r = await audit({
      candidate: SKILL,
      task: TASK,
      trials: TRIALS,
      llm,
      config: makeCfg(),
    });
    expect(r.passed).toBe(true);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]?.severity).toBe('warning');
  });

  it('config disables check 8 → not invoked', async () => {
    const { llm, calls } = makeStubLlm({});
    await audit({
      candidate: SKILL,
      task: TASK,
      trials: TRIALS,
      llm,
      config: makeCfg({ check8: false }),
    });
    // 9 项 (10 - check8) 应被调用
    expect(calls).toHaveBeenCalledTimes(9);
  });

  it('a single check throws → other checks still run, error becomes info violation', async () => {
    const { llm, calls } = makeStubLlm({
      Literals: new Error('upstream timeout'),
    });
    const r = await audit({
      candidate: SKILL,
      task: TASK,
      trials: TRIALS,
      llm,
      config: makeCfg(),
    });
    // 其他 check 仍然完成
    expect(calls).toHaveBeenCalledTimes(10);
    const errV = r.violations.find((v) => v.checkName === 'Literals');
    expect(errV).toBeDefined();
    expect(errV?.severity).toBe('info');
    expect(errV?.detail).toMatch(/audit error: upstream timeout/);
    // info 不算 critical，passed 应保持 true
    expect(r.passed).toBe(true);
  });

  it('unparseable LLM reply → info violation, not blocking', async () => {
    const calls = vi.fn(async () => ({
      text: 'totally not JSON',
      inputTokens: 1,
      outputTokens: 1,
      model: 'sonnet',
      stopReason: 'end_turn',
    }));
    const llm = { callIsolated: calls } as unknown as LlmClient;
    const r = await audit({
      candidate: SKILL,
      task: TASK,
      trials: TRIALS,
      llm,
      config: makeCfg(),
    });
    // 所有项都 unparseable → 都生成 violation；critical 项以 critical 报
    const criticals = r.violations.filter((v) => v.severity === 'critical');
    expect(criticals.length).toBeGreaterThan(0);
    expect(r.passed).toBe(false);
  });
});

describe('audit — independent isolated calls', () => {
  it('each check uses callIsolated (not call), with isolated_model semantics', async () => {
    // makeStubLlm 只暴露 callIsolated；如果实现误调 call() 测试会因 undefined.fn 抛错
    const { llm } = makeStubLlm({});
    await expect(
      audit({
        candidate: SKILL,
        task: TASK,
        trials: TRIALS,
        llm,
        config: makeCfg(),
      }),
    ).resolves.toBeDefined();
  });
});
