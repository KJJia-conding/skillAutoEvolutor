import { describe, expect, it, vi } from 'vitest';
import {
  DiversityError,
  StrategyParseError,
  checkDiversity,
  generate,
} from '../../src/stages/strategy-generator.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { TaskContext } from '../../src/types/skill.js';
import type { Skill } from '../../src/types/skill.js';
import type { Strategy } from '../../src/types/trial.js';

function makeStubLlm(
  texts: string[],
): { llm: LlmClient; calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn(async () => {
    const t = texts.shift() ?? '[]';
    return {
      text: t,
      inputTokens: 1,
      outputTokens: 1,
      model: 'm',
      stopReason: 'end_turn',
    };
  });
  return { llm: { call: calls } as unknown as LlmClient, calls };
}

const TASK: TaskContext = {
  skillName: 'pr-reviewer',
  skillDir: '/skills/pr-reviewer',
  changeType: 'enhance_rule',
  instruction: 'tighten PR rule',
  evalDir: '/evals/pr-reviewer',
  trainEvalSet: {},
  testEvalSet: {},
};

const SKILL: Skill = {
  name: 'pr-reviewer',
  description: 'd',
  body: '# Title\n\nbody\n',
  scripts: {},
  references: {},
  sourceDir: '/skills/pr-reviewer',
};

function strats(n: number, allSame = false): string {
  const arr: Strategy[] = [];
  for (let i = 0; i < n; i++) {
    arr.push({
      id: `s-${i}`,
      approach: allSame ? 'A' : `approach-${i}`,
      toolPreference: allSame ? 'P' : `tools-${i}`,
      abstractionLevel: allSame ? 'L' : `level-${i}`,
      focusArea: allSame ? 'F' : `focus-${i}`,
    });
  }
  return JSON.stringify(arr);
}

describe('strategy-generator — happy path', () => {
  it('returns K diverse strategies on first try', async () => {
    const { llm, calls } = makeStubLlm([strats(4)]);
    const r = await generate({
      task: TASK,
      currentSkill: SKILL,
      K: 4,
      llm,
    });
    expect(r).toHaveLength(4);
    expect(calls).toHaveBeenCalledOnce();
  });

  it('R=0 mode: prompt mentions BOOTSTRAP when currentSkill is null', async () => {
    const { llm, calls } = makeStubLlm([strats(4)]);
    await generate({
      task: TASK,
      currentSkill: null,
      K: 4,
      llm,
    });
    const userMsg = (calls.mock.calls[0]?.[0] as { messages: { content: string }[] })
      .messages[0]?.content;
    expect(userMsg).toContain('BOOTSTRAP');
  });

  it('prevTraces injected when round > 0', async () => {
    const { llm, calls } = makeStubLlm([strats(4)]);
    await generate({
      task: TASK,
      currentSkill: SKILL,
      prevTraces: [
        {
          trace: {
            strategyId: 's-0',
            toolCalls: [],
            intermediateResults: [],
            finalOutput: '',
            tokensUsed: 0,
            turns: 5,
            wallClockSeconds: 0,
          },
          passed: false,
        },
      ],
      K: 4,
      llm,
    });
    const userMsg = (calls.mock.calls[0]?.[0] as { messages: { content: string }[] })
      .messages[0]?.content;
    expect(userMsg).toContain('Previous round traces');
    expect(userMsg).toContain('STRESS-TEST');
  });
});

describe('strategy-generator — diversity', () => {
  it('checkDiversity passes when any axis differs', () => {
    const r = checkDiversity([
      { id: '1', approach: 'a', toolPreference: 'b', abstractionLevel: 'c', focusArea: 'd' },
      { id: '2', approach: 'a', toolPreference: 'b', abstractionLevel: 'c', focusArea: 'D' },
    ]);
    expect(r.ok).toBe(true);
  });

  it('checkDiversity fails when two are identical on all axes', () => {
    const r = checkDiversity([
      { id: '1', approach: 'a', toolPreference: 'b', abstractionLevel: 'c', focusArea: 'd' },
      { id: '2', approach: 'a', toolPreference: 'b', abstractionLevel: 'c', focusArea: 'd' },
    ]);
    expect(r.ok).toBe(false);
  });

  it('checkDiversity fails on duplicate id', () => {
    const r = checkDiversity([
      { id: 'dup', approach: 'a', toolPreference: 'b', abstractionLevel: 'c', focusArea: 'd' },
      { id: 'dup', approach: 'A', toolPreference: 'B', abstractionLevel: 'C', focusArea: 'D' },
    ]);
    expect(r.ok).toBe(false);
  });

  it('retries once when first attempt is non-diverse, accepts second', async () => {
    const { llm, calls } = makeStubLlm([strats(4, true), strats(4)]);
    const r = await generate({ task: TASK, currentSkill: SKILL, K: 4, llm });
    expect(r).toHaveLength(4);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('throws DiversityError when retry still non-diverse', async () => {
    const { llm } = makeStubLlm([strats(4, true), strats(4, true)]);
    await expect(
      generate({ task: TASK, currentSkill: SKILL, K: 4, llm }),
    ).rejects.toBeInstanceOf(DiversityError);
  });
});

describe('strategy-generator — parse errors', () => {
  it('throws StrategyParseError when LLM returns non-JSON', async () => {
    const { llm } = makeStubLlm(['this is not JSON', 'still not']);
    await expect(
      generate({ task: TASK, currentSkill: SKILL, K: 4, llm }),
    ).rejects.toBeInstanceOf(StrategyParseError);
  });

  it('throws StrategyParseError when fewer than K strategies returned', async () => {
    const { llm } = makeStubLlm([strats(2), strats(2)]);
    await expect(
      generate({ task: TASK, currentSkill: SKILL, K: 4, llm }),
    ).rejects.toBeInstanceOf(StrategyParseError);
  });

  it('extracts JSON from ```json fence', async () => {
    const fenced = '```json\n' + strats(4) + '\n```';
    const { llm } = makeStubLlm([fenced]);
    const r = await generate({ task: TASK, currentSkill: SKILL, K: 4, llm });
    expect(r).toHaveLength(4);
  });
});
