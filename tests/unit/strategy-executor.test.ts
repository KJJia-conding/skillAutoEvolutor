import { describe, expect, it } from 'vitest';
import { runWithStrategies } from '../../src/stages/strategy-executor.js';
import type { IClaudeCli, ClaudeStreamEvent } from '../../src/core/claude-cli.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { TaskContext, Skill } from '../../src/types/skill.js';
import type { Strategy } from '../../src/types/trial.js';

const TASK: TaskContext = {
  skillName: 'pr-reviewer',
  skillDir: '/skills/pr-reviewer',
  changeType: 'enhance_rule',
  instruction: 'review PRs',
  evalDir: '/evals/pr-reviewer',
  trainEvalSet: {},
  testEvalSet: {},
};

const SKILL: Skill = {
  name: 'pr-reviewer',
  description: 'd',
  body: '# T\n',
  scripts: {},
  references: {},
  sourceDir: '/skills/pr-reviewer',
};

function strats(n: number): Strategy[] {
  const arr: Strategy[] = [];
  for (let i = 0; i < n; i++) {
    arr.push({
      id: `s-${i}`,
      approach: `a-${i}`,
      toolPreference: 'read',
      abstractionLevel: 'concrete',
      focusArea: `f-${i}`,
    });
  }
  return arr;
}

function makeStubCli(behavior: (s: string) => {
  text: string;
  events?: ClaudeStreamEvent[];
  timedOut?: boolean;
  delay?: number;
}): IClaudeCli {
  return {
    async run(opts) {
      const r = behavior(opts.query);
      if (r.delay !== undefined) await new Promise((res) => setTimeout(res, r.delay));
      r.events?.forEach((ev) => opts.onEvent?.(ev));
      return {
        triggered: false,
        events: r.events ?? [],
        text: r.text,
        exitCode: 0,
        wallClockSeconds: 0.05,
        timedOut: r.timedOut ?? false,
      };
    },
  };
}

const fakeLlm = {} as unknown as LlmClient;

describe('strategy-executor — happy path', () => {
  it('runs K strategies in parallel, returns K TrialResults', async () => {
    const cli = makeStubCli(() => ({
      text: 'OK output of length...... .'.repeat(40),
      events: [
        { type: 'message_start' },
        { type: 'tool_use', name: 'Read', input: { path: '/x' } },
      ],
    }));
    const r = await runWithStrategies({
      task: TASK,
      strategies: strats(4),
      currentSkill: SKILL,
      timeoutMs: 30_000,
      cli,
      llm: fakeLlm,
      projectRoot: '/proj',
    });
    expect(r).toHaveLength(4);
    for (const t of r) {
      expect(t.passed).toBe(true);
      expect(t.trace.toolCalls).toHaveLength(1);
      expect(t.trace.turns).toBe(1);
    }
  });

  it('strategy ids preserved in trace', async () => {
    const cli = makeStubCli(() => ({ text: 'a'.repeat(800) }));
    const r = await runWithStrategies({
      task: TASK,
      strategies: strats(3),
      currentSkill: SKILL,
      timeoutMs: 10_000,
      cli,
      llm: fakeLlm,
      projectRoot: '/proj',
    });
    expect(r.map((t) => t.strategyId)).toEqual(['s-0', 's-1', 's-2']);
  });

  it('empty output trial → reward=0 / passed=false', async () => {
    const cli = makeStubCli(() => ({ text: '' }));
    const r = await runWithStrategies({
      task: TASK,
      strategies: strats(2),
      currentSkill: SKILL,
      timeoutMs: 5_000,
      cli,
      llm: fakeLlm,
      projectRoot: '/proj',
    });
    expect(r[0]?.passed).toBe(false);
    expect(r[0]?.reward).toBe(0);
  });

  it('timed-out trial recorded via metadata.timedOut', async () => {
    const cli: IClaudeCli = {
      async run() {
        return {
          triggered: false,
          events: [],
          text: '',
          exitCode: null,
          wallClockSeconds: 0,
          timedOut: true,
        };
      },
    };
    const r = await runWithStrategies({
      task: TASK,
      strategies: strats(1),
      currentSkill: SKILL,
      timeoutMs: 1_000,
      cli,
      llm: fakeLlm,
      projectRoot: '/proj',
    });
    expect(r[0]?.trace.metadata?.timedOut).toBe(true);
    expect(r[0]?.passed).toBe(false);
  });
});

describe('strategy-executor — failure recovery', () => {
  it('one trial throws, others succeed: failed trial returns degraded result', async () => {
    let i = 0;
    const cli: IClaudeCli = {
      async run() {
        i++;
        if (i === 2) throw new Error('subprocess crashed');
        return {
          triggered: false,
          events: [],
          text: 'a'.repeat(800),
          exitCode: 0,
          wallClockSeconds: 0.05,
          timedOut: false,
        };
      },
    };
    const r = await runWithStrategies({
      task: TASK,
      strategies: strats(3),
      currentSkill: SKILL,
      timeoutMs: 10_000,
      cli,
      llm: fakeLlm,
      projectRoot: '/proj',
    });
    expect(r).toHaveLength(3);
    const failed = r.find((t) => !t.passed && t.reward === 0);
    expect(failed).toBeDefined();
    expect(failed?.trace.metadata?.error).toMatch(/subprocess crashed/);
  });
});

describe('strategy-executor — custom grader', () => {
  it('respects injected grader', async () => {
    const cli = makeStubCli(() => ({ text: 'ANYTHING' }));
    const r = await runWithStrategies({
      task: TASK,
      strategies: strats(2),
      currentSkill: SKILL,
      timeoutMs: 5_000,
      cli,
      llm: fakeLlm,
      projectRoot: '/proj',
      grade: async (_trace, s) =>
        s.id === 's-0'
          ? { reward: 1, passed: true }
          : { reward: 0.1, passed: false },
    });
    expect(r[0]?.reward).toBe(1);
    expect(r[0]?.passed).toBe(true);
    expect(r[1]?.passed).toBe(false);
  });
});
