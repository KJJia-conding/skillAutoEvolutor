import { describe, expect, it, vi } from 'vitest';
import {
  TraceAnalyzeParseError,
  contrast,
} from '../../src/stages/trace-analyzer.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { Trace } from '../../src/types/trial.js';
import type { Skill } from '../../src/types/skill.js';

function makeStubLlm(texts: string[]): {
  llm: LlmClient;
  calls: ReturnType<typeof vi.fn>;
} {
  const calls = vi.fn(async () => {
    const t = texts.shift() ?? '{}';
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

const SKILL: Skill = {
  name: 'x',
  description: 'd',
  body: '# T\nbody\n',
  scripts: {},
  references: {},
  sourceDir: '/x',
};

function makeTrace(id: string, finalOutput = ''): Trace {
  return {
    strategyId: id,
    toolCalls: [],
    intermediateResults: [],
    finalOutput,
    tokensUsed: 0,
    turns: 1,
    wallClockSeconds: 0,
  };
}

const VALID_DELTA_JSON = JSON.stringify({
  missingGuidance: ['always check input length first'],
  misleadingGuidance: [],
  uncoveredPatterns: ['multi-line input'],
  reusableCode: [],
  sourceTraceIds: ['s-1', 's-2'],
});

describe('trace-analyzer — happy path', () => {
  it('parses valid Delta JSON and filters bad sourceTraceIds', async () => {
    const polluted = JSON.stringify({
      missingGuidance: ['x'],
      sourceTraceIds: ['s-1', 's-bogus'],
    });
    const { llm } = makeStubLlm([polluted]);
    const r = await contrast({
      successTraces: [makeTrace('s-1', 'good')],
      failureTraces: [makeTrace('s-2', 'bad')],
      currentSkill: SKILL,
      iteration: 1,
      llm,
    });
    expect(r.missingGuidance).toEqual(['x']);
    expect(r.sourceTraceIds).toEqual(['s-1']);
  });

  it('extracts JSON from ```json fence', async () => {
    const fenced = '```json\n' + VALID_DELTA_JSON + '\n```';
    const { llm } = makeStubLlm([fenced]);
    const r = await contrast({
      successTraces: [makeTrace('s-1')],
      failureTraces: [makeTrace('s-2')],
      currentSkill: SKILL,
      iteration: 1,
      llm,
    });
    expect(r.missingGuidance.length).toBe(1);
  });
});

describe('trace-analyzer — prompt branching', () => {
  it('iteration=0 + currentSkill=null ⇒ BOOTSTRAP system prompt', async () => {
    const { llm, calls } = makeStubLlm([VALID_DELTA_JSON]);
    await contrast({
      successTraces: [makeTrace('s-1')],
      failureTraces: [],
      currentSkill: null,
      iteration: 0,
      llm,
    });
    const sys = (calls.mock.calls[0]?.[0] as { system: string }).system;
    expect(sys).toContain('BOOTSTRAP');
  });

  it('iteration>0 + currentSkill set ⇒ MISLEADS-mode system prompt', async () => {
    const { llm, calls } = makeStubLlm([VALID_DELTA_JSON]);
    await contrast({
      successTraces: [makeTrace('s-1')],
      failureTraces: [makeTrace('s-2')],
      currentSkill: SKILL,
      iteration: 2,
      llm,
    });
    const sys = (calls.mock.calls[0]?.[0] as { system: string }).system;
    expect(sys).toContain('MISLEADS');
  });

  it('empty success set: prompt mentions missingGuidance focus', async () => {
    const { llm, calls } = makeStubLlm([VALID_DELTA_JSON]);
    await contrast({
      successTraces: [],
      failureTraces: [makeTrace('s-2')],
      currentSkill: SKILL,
      iteration: 1,
      llm,
    });
    const user = (
      calls.mock.calls[0]?.[0] as { messages: { content: string }[] }
    ).messages[0]?.content;
    expect(user).toContain('success set EMPTY');
  });

  it('empty failure set: prompt mentions reusableCode focus', async () => {
    const { llm, calls } = makeStubLlm([VALID_DELTA_JSON]);
    await contrast({
      successTraces: [makeTrace('s-1')],
      failureTraces: [],
      currentSkill: SKILL,
      iteration: 1,
      llm,
    });
    const user = (
      calls.mock.calls[0]?.[0] as { messages: { content: string }[] }
    ).messages[0]?.content;
    expect(user).toContain('failure set EMPTY');
  });
});

describe('trace-analyzer — error paths', () => {
  it('retries once on parse error then succeeds', async () => {
    const { llm, calls } = makeStubLlm(['not json', VALID_DELTA_JSON]);
    const r = await contrast({
      successTraces: [makeTrace('s-1')],
      failureTraces: [makeTrace('s-2')],
      currentSkill: SKILL,
      iteration: 1,
      llm,
    });
    expect(r.missingGuidance.length).toBe(1);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('throws TraceAnalyzeParseError after max retries exceeded', async () => {
    const { llm } = makeStubLlm(['not json', 'still no']);
    await expect(
      contrast({
        successTraces: [makeTrace('s-1')],
        failureTraces: [makeTrace('s-2')],
        currentSkill: SKILL,
        iteration: 1,
        llm,
      }),
    ).rejects.toBeInstanceOf(TraceAnalyzeParseError);
  });

  it('Delta defaults: empty input → all four arrays empty', async () => {
    const minimal = '{}';
    const { llm } = makeStubLlm([minimal]);
    const r = await contrast({
      successTraces: [makeTrace('s-1')],
      failureTraces: [],
      currentSkill: SKILL,
      iteration: 1,
      llm,
    });
    expect(r.missingGuidance).toEqual([]);
    expect(r.misleadingGuidance).toEqual([]);
    expect(r.uncoveredPatterns).toEqual([]);
    expect(r.reusableCode).toEqual([]);
  });
});
