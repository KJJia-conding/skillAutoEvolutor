import { describe, expect, it, vi } from 'vitest';
import { PatchError, patch } from '../../src/stages/skill-patcher.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { Skill, TaskContext } from '../../src/types/skill.js';
import type { Delta } from '../../src/types/delta.js';
import type { Violation } from '../../src/types/audit.js';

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
  body: [
    '# Title',
    '',
    '## Section A',
    '',
    'a body',
    '',
    '## Section B',
    '',
    'b body',
    '',
  ].join('\n'),
  scripts: { 'helper.ts': 'export const x = 1;' },
  references: {},
  sourceDir: '/skills/pr-reviewer',
};

const DELTA: Delta = {
  missingGuidance: ['always check input length'],
  misleadingGuidance: [],
  uncoveredPatterns: [],
  reusableCode: [],
  sourceTraceIds: [],
};

function makeStubLlm(text: string): {
  llm: LlmClient;
  calls: ReturnType<typeof vi.fn>;
} {
  const calls = vi.fn(async () => ({
    text,
    inputTokens: 1,
    outputTokens: 1,
    model: 'm',
    stopReason: 'end_turn',
  }));
  return { llm: { call: calls } as unknown as LlmClient, calls };
}

describe('skill-patcher — happy path', () => {
  it('returns new Skill, currentSkill unchanged (immutability)', async () => {
    const revised = [
      '```markdown',
      '---',
      'name: pr-reviewer',
      'description: improved',
      '---',
      '',
      '# Title',
      '',
      '## Section A',
      '',
      'a body',
      '',
      '## Section B',
      '',
      'b body',
      '',
      '## Section C',
      '',
      'always check input length',
      '',
      '```',
    ].join('\n');
    const { llm } = makeStubLlm(revised);
    const next = await patch({
      currentSkill: SKILL,
      delta: DELTA,
      task: TASK,
      llm,
    });
    expect(next).not.toBe(SKILL);
    expect(next.body).toContain('## Section C');
    expect(next.description).toBe('improved');
    // currentSkill 字段未被改动
    expect(SKILL.body).not.toContain('## Section C');
    expect(SKILL.description).toBe('d');
    // scripts/references 也是新引用
    expect(next.scripts).not.toBe(SKILL.scripts);
    expect(next.scripts).toEqual(SKILL.scripts);
  });

  it('previousViolations injected into prompt', async () => {
    const revised = [
      '```markdown',
      '---',
      'name: pr-reviewer',
      'description: d',
      '---',
      '# Title',
      '## Section A',
      'a',
      '## Section B',
      'b',
      '```',
    ].join('\n');
    const { llm, calls } = makeStubLlm(revised);
    const violations: Violation[] = [
      {
        checkId: 1,
        checkName: 'Framing',
        severity: 'critical',
        detail: 'too vague',
        fixHint: 'add concrete examples',
      },
    ];
    await patch({
      currentSkill: SKILL,
      delta: DELTA,
      task: TASK,
      llm,
      previousViolations: violations,
    });
    const userMsg = (calls.mock.calls[0]?.[0] as { messages: { content: string }[] })
      .messages[0]?.content;
    expect(userMsg).toContain('Previous audit violations');
    expect(userMsg).toContain('Framing');
    expect(userMsg).toContain('add concrete examples');
  });
});

describe('skill-patcher — error paths', () => {
  it('empty LLM output → PatchError', async () => {
    const { llm } = makeStubLlm('   ');
    await expect(
      patch({ currentSkill: SKILL, delta: DELTA, task: TASK, llm }),
    ).rejects.toBeInstanceOf(PatchError);
  });

  it('non-markdown output (no fence, no ---) → PatchError', async () => {
    const { llm } = makeStubLlm('Sorry, I cannot help with that.');
    await expect(
      patch({ currentSkill: SKILL, delta: DELTA, task: TASK, llm }),
    ).rejects.toBeInstanceOf(PatchError);
  });

  it('name change → PatchError', async () => {
    const revised = [
      '```markdown',
      '---',
      'name: RENAMED',
      'description: d',
      '---',
      '# Title',
      '## Section A',
      'a',
      '## Section B',
      'b',
      '```',
    ].join('\n');
    const { llm } = makeStubLlm(revised);
    await expect(
      patch({ currentSkill: SKILL, delta: DELTA, task: TASK, llm }),
    ).rejects.toMatchObject({ name: 'PatchError', message: /skill name mutated/ });
  });

  it('structure violation (section dropped) → PatchError with violations[]', async () => {
    const revised = [
      '```markdown',
      '---',
      'name: pr-reviewer',
      'description: d',
      '---',
      '# Title',
      '## Section A',
      'only A',
      '```',
    ].join('\n');
    const { llm } = makeStubLlm(revised);
    let captured: PatchError | null = null;
    try {
      await patch({ currentSkill: SKILL, delta: DELTA, task: TASK, llm });
    } catch (e) {
      captured = e as PatchError;
    }
    expect(captured).toBeInstanceOf(PatchError);
    expect((captured as PatchError).violations?.length).toBeGreaterThan(0);
  });

  it('frontmatter parse failure → PatchError', async () => {
    const revised = [
      '```markdown',
      'no frontmatter at all',
      '```',
    ].join('\n');
    const { llm } = makeStubLlm(revised);
    await expect(
      patch({ currentSkill: SKILL, delta: DELTA, task: TASK, llm }),
    ).rejects.toBeInstanceOf(PatchError);
  });
});
