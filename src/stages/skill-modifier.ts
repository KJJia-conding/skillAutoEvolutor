/**
 * Skill Modifier — 线性管道用的 LLM SKILL.md 改写器。
 *
 * 流程：
 *   1. assertNotLocked — `.rolled_back` 闭锁拒绝二次修改
 *   2. backupSkill — 复用已有备份（重试场景）
 *   3. 拼 prompt：cr.intent / change_type / sample_inputs / 当前 SKILL.md / failureHistory
 *   4. llm.call → 改写后 markdown
 *   5. 解析 → 校验：含 frontmatter、name 不变 + validateStructure
 *   6. saveSkill 写回
 *
 * 参考 music-skills-eval_new/automation/skill_modifier.py。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  assertNotLocked,
  backupSkill,
  rollback as backupRollback,
} from '../core/backup.js';
import {
  loadSkill,
  parseSkillMd,
  saveSkill,
  validateStructure,
} from '../core/skill-io.js';
import type { Config } from '../core/config.js';
import type { LlmClient } from '../core/llm-client.js';
import type { ChangeRequest } from '../types/change-request.js';
import type { Skill } from '../types/skill.js';
import type { FailureDetail } from '../types/version.js';
import type { Violation } from '../types/audit.js';

export class StructureViolation extends Error {
  readonly violations: Violation[];
  constructor(violations: Violation[]) {
    super(
      `LLM-modified skill failed structure guard: ${violations
        .map((v) => v.detail)
        .join(' | ')}`,
    );
    this.name = 'StructureViolation';
    this.violations = violations;
  }
}

export class EmptyLlmOutputError extends Error {
  constructor() {
    super('LLM returned empty / non-markdown output');
    this.name = 'EmptyLlmOutputError';
  }
}

export class NameMismatchError extends Error {
  constructor(oldName: string, newName: string) {
    super(`skill name changed by LLM: ${oldName} → ${newName} (forbidden)`);
    this.name = 'NameMismatchError';
  }
}

export interface ModifyOptions {
  cr: ChangeRequest;
  /** runId 等同 crId 在线性管道；bootstrap 模式上层自定义。 */
  runId: string;
  /** Skill 目录绝对路径。 */
  skillDir: string;
  config: Config;
  llm: LlmClient;
  /** 上次失败历史；不为空时注入 prompt 让 LLM 知错。 */
  failureHistory?: FailureDetail[];
}

/**
 * 修改 skill：备份 → LLM 改写 → 结构守护 → 写回。
 *
 * 抛错时不会写入磁盘（保留原 skill）。
 */
export async function modify(opts: ModifyOptions): Promise<Skill> {
  assertNotLocked(opts.runId, opts.config);
  const oldSkill = loadSkill(opts.skillDir);
  backupSkill(opts.skillDir, opts.runId, opts.config);

  const sys = buildSystemPrompt();
  const user = buildUserPrompt(opts.cr, oldSkill, opts.failureHistory ?? []);
  const r = await opts.llm.call({
    system: sys,
    messages: [{ role: 'user', content: user }],
  });
  const text = r.text.trim();
  if (text.length === 0) throw new EmptyLlmOutputError();

  // 抠 SKILL.md 块：兼容 ```markdown / ```md / 直出
  const md = extractMarkdown(text);
  if (md === null) throw new EmptyLlmOutputError();

  const parsed = parseSkillMd(md);
  const newName = parsed.frontmatter.name;
  if (newName !== oldSkill.name) {
    throw new NameMismatchError(oldSkill.name, String(newName));
  }
  const newDescription =
    typeof parsed.frontmatter.description === 'string'
      ? parsed.frontmatter.description
      : oldSkill.description;

  const newSkill: Skill = {
    name: oldSkill.name,
    description: newDescription,
    body: parsed.body,
    scripts: oldSkill.scripts,
    references: oldSkill.references,
    sourceDir: oldSkill.sourceDir,
  };

  const violations = validateStructure(oldSkill, newSkill);
  if (violations.length > 0) throw new StructureViolation(violations);

  saveSkill(newSkill, opts.skillDir);
  return newSkill;
}

/** 从备份恢复 skill 并落 .rolled_back 标记。 */
export function rollback(opts: {
  skillDir: string;
  runId: string;
  config: Config;
}): void {
  backupRollback(opts.skillDir, opts.runId, opts.config);
}

// --------------- internals ---------------

function buildSystemPrompt(): string {
  return [
    'You are a careful skill maintainer.',
    'You receive a SKILL.md and a change request, and you must output the FULL revised SKILL.md.',
    'Hard constraints:',
    '1. Preserve the YAML frontmatter `name` field exactly.',
    '2. Do NOT remove existing markdown headings; you may add new ones.',
    '3. Do NOT shrink the file structurally; refinements only.',
    '4. Reply ONLY with the revised SKILL.md content (frontmatter + body), optionally inside a ```markdown fence.',
  ].join('\n');
}

function buildUserPrompt(
  cr: ChangeRequest,
  skill: Skill,
  history: FailureDetail[],
): string {
  const parts: string[] = [];
  parts.push(`# Change request`);
  parts.push(`- intent: ${cr.intent}`);
  parts.push(`- change_type: ${cr.change_type}`);
  if (cr.sample_inputs.length > 0) {
    parts.push(`- sample_inputs:\n${cr.sample_inputs.map((s) => `  - ${s}`).join('\n')}`);
  }
  if (history.length > 0) {
    parts.push('');
    parts.push(`# Previous attempts failed; address each reason:`);
    history.forEach((h, i) => {
      parts.push(`${i + 1}. ${h.reason}`);
      if (h.failedCaseIds.length > 0) {
        parts.push(`   failed cases: ${h.failedCaseIds.join(', ')}`);
      }
    });
  }
  parts.push('');
  parts.push(`# Current SKILL.md`);
  parts.push('```markdown');
  parts.push(serializeSkillMd(skill));
  parts.push('```');
  return parts.join('\n');
}

function serializeSkillMd(skill: Skill): string {
  const fm = `---\nname: ${skill.name}\ndescription: ${skill.description}\n---`;
  return `${fm}\n${skill.body.startsWith('\n') ? skill.body.slice(1) : skill.body}`;
}

function extractMarkdown(text: string): string | null {
  const fence = /```(?:markdown|md)?\s*\n([\s\S]*?)```/;
  const m = fence.exec(text);
  if (m && typeof m[1] === 'string' && m[1].trim().length > 0) return m[1];
  // 直出：必须以 --- 开头才算合法
  if (text.startsWith('---')) return text;
  return null;
}

// 让 fs / path 在测试中可被覆盖（保留接口供未来扩展，目前不用）。
export const _internals = { fs, path };
