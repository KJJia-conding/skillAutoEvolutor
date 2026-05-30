import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  EvalGenParseError,
  InsufficientCasesError,
  generateOutputEvals,
  generateTriggerEvals,
} from '../../src/stages/eval-case-generator.js';
import type { LlmClient } from '../../src/core/llm-client.js';

function makeStubLlm(
  responses: string[],
): { llm: LlmClient; calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn(async () => {
    const next = responses.shift() ?? '[]';
    return {
      text: next,
      inputTokens: 1,
      outputTokens: 1,
      model: 'm',
      stopReason: 'end_turn',
    };
  });
  const llm = { call: calls } as unknown as LlmClient;
  return { llm, calls };
}

function triggerArray(n: number): string {
  const arr = [];
  for (let i = 0; i < n; i++) {
    arr.push({
      id: `t${i}`,
      query: `query ${i}`,
      shouldTrigger: i % 2 === 0,
    });
  }
  return JSON.stringify(arr);
}

function outputArray(n: number): string {
  const arr = [];
  for (let i = 0; i < n; i++) {
    arr.push({
      id: `o${i}`,
      query: `q ${i}`,
      assertions: [
        { kind: 'contains_text', value: 'a' },
        { kind: 'contains_text', value: 'b' },
      ],
    });
  }
  return JSON.stringify(arr);
}

describe('eval-case-generator — generateTriggerEvals', () => {
  it('happy path: returns ≥minCount cases on first try', async () => {
    const { llm, calls } = makeStubLlm([triggerArray(6)]);
    const cases = await generateTriggerEvals({
      task: 'review PRs',
      sampleInputs: ['s1'],
      llm,
      minCount: 5,
    });
    expect(cases).toHaveLength(6);
    expect(calls).toHaveBeenCalledOnce();
  });

  it('retries once when first attempt is short, then accepts', async () => {
    const { llm, calls } = makeStubLlm([triggerArray(2), triggerArray(6)]);
    const cases = await generateTriggerEvals({
      task: 't',
      sampleInputs: [],
      llm,
      minCount: 5,
    });
    expect(cases).toHaveLength(6);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('throws InsufficientCasesError when retry still short', async () => {
    const { llm, calls } = makeStubLlm([triggerArray(2), triggerArray(2)]);
    await expect(
      generateTriggerEvals({
        task: 't',
        sampleInputs: [],
        llm,
        minCount: 5,
      }),
    ).rejects.toBeInstanceOf(InsufficientCasesError);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('extracts JSON from ```json fenced block', async () => {
    const fenced = '```json\n' + triggerArray(5) + '\n```';
    const { llm } = makeStubLlm([fenced]);
    const cases = await generateTriggerEvals({
      task: 't',
      sampleInputs: [],
      llm,
      minCount: 5,
    });
    expect(cases).toHaveLength(5);
  });

  it('throws EvalGenParseError when no candidate parses', async () => {
    const { llm } = makeStubLlm(['not json at all', 'still not']);
    await expect(
      generateTriggerEvals({
        task: 't',
        sampleInputs: [],
        llm,
        minCount: 5,
      }),
    ).rejects.toBeInstanceOf(EvalGenParseError);
  });
});

describe('eval-case-generator — generateOutputEvals', () => {
  it('happy path: ≥minCount output cases', async () => {
    const { llm } = makeStubLlm([outputArray(3)]);
    const cases = await generateOutputEvals({
      task: 't',
      sampleInputs: [],
      llm,
      minCount: 3,
    });
    expect(cases).toHaveLength(3);
    expect(cases[0]?.assertions).toHaveLength(2);
  });

  it('persists temp_output_cases.json when skillName + evalsRoot provided', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-gen-'));
    try {
      const { llm } = makeStubLlm([outputArray(3)]);
      await generateOutputEvals({
        task: 't',
        sampleInputs: [],
        llm,
        minCount: 3,
        skillName: 'pr-reviewer',
        evalsRoot: tmp,
      });
      const target = path.join(tmp, 'pr-reviewer', 'temp_output_cases.json');
      expect(fs.existsSync(target)).toBe(true);
      const persisted = JSON.parse(fs.readFileSync(target, 'utf-8'));
      expect(persisted).toHaveLength(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('eval-case-generator — persistence safety', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-gen-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('does not touch output_evals.json or trigger_evals.json', async () => {
    fs.mkdirSync(path.join(tmp, 'sk'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'sk', 'output_evals.json'),
      'PROTECTED',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(tmp, 'sk', 'trigger_evals.json'),
      'PROTECTED',
      'utf-8',
    );

    const { llm } = makeStubLlm([triggerArray(5)]);
    await generateTriggerEvals({
      task: 't',
      sampleInputs: [],
      llm,
      minCount: 5,
      skillName: 'sk',
      evalsRoot: tmp,
    });
    expect(fs.readFileSync(path.join(tmp, 'sk', 'output_evals.json'), 'utf-8')).toBe(
      'PROTECTED',
    );
    expect(fs.readFileSync(path.join(tmp, 'sk', 'trigger_evals.json'), 'utf-8')).toBe(
      'PROTECTED',
    );
    expect(fs.existsSync(path.join(tmp, 'sk', 'temp_new_cases.json'))).toBe(true);
  });
});
