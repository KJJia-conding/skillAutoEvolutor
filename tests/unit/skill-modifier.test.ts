import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  EmptyLlmOutputError,
  NameMismatchError,
  StructureViolation,
  modify,
  rollback,
} from '../../src/stages/skill-modifier.js';
import { SkillLockedError } from '../../src/core/backup.js';
import { loadSkill } from '../../src/core/skill-io.js';
import type { Config } from '../../src/core/config.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { ChangeRequest } from '../../src/types/change-request.js';

function makeCfg(root: string): Config {
  return {
    paths: {
      backup_dir: path.join(root, 'backup'),
      state_dir: path.join(root, 'state'),
      evals_root: path.join(root, 'evals'),
      runs_root: path.join(root, 'runs'),
    },
    llm: {
      model: 'm',
      max_tokens: 8192,
      isolated_model: 'm',
      judge_model: 'm',
    },
    quality_gate: {
      pass_rates: { new_case: 0.85, regression: 0.9, delta: 0.1 },
      max_retries: 3,
    },
    iteration: {
      rounds: 2,
      explore_width: 4,
      max_audit_retries: 2,
      round_timeout: 1800,
      pipeline_timeout: 7200,
      simple_types: [],
      iterative_types: [],
      audit_checks: { enable_check_8: true, enable_check_9: true },
    },
    api: { base_url: '', poll_path: '', update_path: '', timeout_seconds: 30 },
    cron: { schedule: '*/30 * * * *' },
    webhook: { url: '' },
    orphan: { ttl_seconds: 7200 },
    logging: { level: 'info' },
  } as unknown as Config;
}

function makeSkillDir(root: string, opts?: { name?: string }): string {
  const dir = path.join(root, 'skill-x');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    [
      '---',
      `name: ${opts?.name ?? 'skill-x'}`,
      'description: original description',
      '---',
      '',
      '# Title',
      '',
      '## Section A',
      '',
      'original section A body',
      '',
      '## Section B',
      '',
      'original section B body',
      '',
    ].join('\n'),
    'utf-8',
  );
  return dir;
}

function makeStubLlm(text: string): { llm: LlmClient; calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn(async () => ({
    text,
    inputTokens: 10,
    outputTokens: 20,
    model: 'm',
    stopReason: 'end_turn',
  }));
  return { llm: { call: calls } as unknown as LlmClient, calls };
}

const CR: ChangeRequest = {
  id: 'cr-1',
  skill: 'skill-x',
  intent: 'tighten the rule',
  change_type: 'enhance_rule',
  target_files: ['SKILL.md'],
  sample_inputs: ['s1', 's2'],
};

let root: string;
let cfg: Config;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-modifier-'));
  cfg = makeCfg(root);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('skill-modifier — happy path', () => {
  it('LLM revision passes structure guard and writes back', async () => {
    const skill = makeSkillDir(root);
    const revised = [
      '```markdown',
      '---',
      'name: skill-x',
      'description: improved description',
      '---',
      '',
      '# Title',
      '',
      '## Section A',
      '',
      'improved section A body',
      '',
      '## Section B',
      '',
      'original section B body',
      '',
      '## Section C',
      '',
      'new section added',
      '',
      '```',
    ].join('\n');
    const { llm, calls } = makeStubLlm(revised);
    const result = await modify({
      cr: CR,
      runId: 'run-happy',
      skillDir: skill,
      config: cfg,
      llm,
    });
    expect(result.description).toBe('improved description');
    expect(result.body).toContain('## Section C');
    expect(calls).toHaveBeenCalledOnce();

    const reloaded = loadSkill(skill);
    expect(reloaded.body).toContain('## Section C');
    // 备份目录存在
    expect(fs.existsSync(path.join(cfg.paths.backup_dir, 'run-happy'))).toBe(true);
  });

  it('accepts raw frontmatter without fence', async () => {
    const skill = makeSkillDir(root);
    const revised = [
      '---',
      'name: skill-x',
      'description: d2',
      '---',
      '',
      '# Title',
      '',
      '## Section A',
      '',
      'a',
      '',
      '## Section B',
      '',
      'b',
    ].join('\n');
    const { llm } = makeStubLlm(revised);
    const r = await modify({
      cr: CR,
      runId: 'run-2',
      skillDir: skill,
      config: cfg,
      llm,
    });
    expect(r.description).toBe('d2');
  });
});

describe('skill-modifier — failure paths', () => {
  it('locked run throws SkillLockedError without calling LLM', async () => {
    const skill = makeSkillDir(root);
    // 先正常修一次
    const revised = [
      '```markdown',
      '---',
      'name: skill-x',
      'description: d2',
      '---',
      '# Title',
      '## Section A',
      'a',
      '## Section B',
      'b',
      '```',
    ].join('\n');
    const { llm } = makeStubLlm(revised);
    await modify({
      cr: CR,
      runId: 'run-lock',
      skillDir: skill,
      config: cfg,
      llm,
    });
    rollback({ skillDir: skill, runId: 'run-lock', config: cfg });

    const stub2 = makeStubLlm('SHOULD NOT BE CALLED');
    await expect(
      modify({
        cr: CR,
        runId: 'run-lock',
        skillDir: skill,
        config: cfg,
        llm: stub2.llm,
      }),
    ).rejects.toBeInstanceOf(SkillLockedError);
    expect(stub2.calls).not.toHaveBeenCalled();
  });

  it('empty LLM output throws EmptyLlmOutputError, file unchanged', async () => {
    const skill = makeSkillDir(root);
    const before = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8');
    const { llm } = makeStubLlm('   ');
    await expect(
      modify({
        cr: CR,
        runId: 'run-empty',
        skillDir: skill,
        config: cfg,
        llm,
      }),
    ).rejects.toBeInstanceOf(EmptyLlmOutputError);
    expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8')).toBe(before);
  });

  it('name change throws NameMismatchError', async () => {
    const skill = makeSkillDir(root);
    const before = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8');
    const revised = [
      '```markdown',
      '---',
      'name: skill-RENAMED',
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
      modify({
        cr: CR,
        runId: 'run-name',
        skillDir: skill,
        config: cfg,
        llm,
      }),
    ).rejects.toBeInstanceOf(NameMismatchError);
    expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8')).toBe(before);
  });

  it('structure violation (section dropped) throws and preserves original', async () => {
    const skill = makeSkillDir(root);
    const before = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8');
    const revised = [
      '```markdown',
      '---',
      'name: skill-x',
      'description: d',
      '---',
      '# Title',
      '## Section A',
      'a only',
      '```',
    ].join('\n');
    const { llm } = makeStubLlm(revised);
    await expect(
      modify({
        cr: CR,
        runId: 'run-struct',
        skillDir: skill,
        config: cfg,
        llm,
      }),
    ).rejects.toBeInstanceOf(StructureViolation);
    expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8')).toBe(before);
  });
});

describe('skill-modifier — failure history is fed into prompt', () => {
  it('second call with failureHistory injects reasons', async () => {
    const skill = makeSkillDir(root);
    const revised = [
      '```markdown',
      '---',
      'name: skill-x',
      'description: d2',
      '---',
      '# Title',
      '## Section A',
      'a',
      '## Section B',
      'b',
      '```',
    ].join('\n');
    const { llm, calls } = makeStubLlm(revised);
    await modify({
      cr: CR,
      runId: 'run-hist',
      skillDir: skill,
      config: cfg,
      llm,
      failureHistory: [
        {
          reason: 'delta 0.030 < 0.100',
          failedCaseIds: ['c1'],
          expectedVsActual: [],
          attemptedAt: '2026-05-30T00:00:00Z',
        },
      ],
    });
    const userPrompt = calls.mock.calls[0]?.[0] as { messages: { content: string }[] };
    expect(userPrompt.messages[0]?.content).toContain('delta 0.030');
    expect(userPrompt.messages[0]?.content).toContain('c1');
  });
});

describe('skill-modifier — backup reuse', () => {
  it('second modify call on same runId reuses existing backup', async () => {
    const skill = makeSkillDir(root);
    const revised = [
      '```markdown',
      '---',
      'name: skill-x',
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
    await modify({
      cr: CR,
      runId: 'run-reuse',
      skillDir: skill,
      config: cfg,
      llm,
    });
    const backupSkill = path.join(
      cfg.paths.backup_dir,
      'run-reuse',
      'skill-x',
      'SKILL.md',
    );
    const backupContent = fs.readFileSync(backupSkill, 'utf-8');

    // 改一次后再修——backup 应保留**最初**版本
    await modify({
      cr: CR,
      runId: 'run-reuse',
      skillDir: skill,
      config: cfg,
      llm,
    });
    expect(fs.readFileSync(backupSkill, 'utf-8')).toBe(backupContent);
    expect(backupContent).toContain('original description');
  });
});
