/**
 * Skill Patcher — 基于 Δ 对当前 skill 做最小定向修补（论文 §3.2.3 / 公式 (3)）。
 *
 * 责任：把 Delta 注入 prompt，让 LLM 输出修补后的 SKILL.md（含可能的 scripts/references
 * 增量）；解析后做结构守护校验；返回**新** Skill 对象（不可变）。
 *
 * 不可变性：拷贝 currentSkill 后修改新对象，currentSkill 引用与字段都不被改动。
 *
 * 反馈回灌：当上游传入 previousSkill / previousViolations 时，prompt 注入"上次违规
 * 列表 + 必须修正"。
 *
 * 错误：
 *   - PatchError：LLM 输出无法解析 / 解析后结构不达标 / name 被改 / 空输出
 *
 * 参考 music-skills-eval_new/automation/skill_patcher.py。
 */
import { parseSkillMd, validateStructure } from '../core/skill-io.js';
import { SkillSchema, type Skill } from '../types/skill.js';
import type { Delta } from '../types/delta.js';
import type { Violation } from '../types/audit.js';
import type { TaskContext } from '../types/skill.js';
import type { LlmClient } from '../core/llm-client.js';

export class PatchError extends Error {
  readonly violations?: Violation[];
  constructor(detail: string, violations?: Violation[]) {
    super(`patch failed: ${detail}`);
    this.name = 'PatchError';
    if (violations !== undefined) this.violations = violations;
  }
}

export interface PatchOptions {
  currentSkill: Skill;
  delta: Delta;
  task: TaskContext;
  llm: LlmClient;
  /** 上一次 audit 失败的 candidate（用于反馈回灌）。 */
  previousSkill?: Skill;
  /** 上一次 audit 的违规列表；prompt 显式注入"必须修正"。 */
  previousViolations?: Violation[];
}

export async function patch(opts: PatchOptions): Promise<Skill> {
  const sys = buildSystemPrompt();
  const user = buildUserPrompt(opts);
  const r = await opts.llm.call({
    system: sys,
    messages: [{ role: 'user', content: user }],
    maxTokens: 4096,
  });
  const text = r.text.trim();
  if (text.length === 0) throw new PatchError('LLM returned empty output');

  const md = extractMarkdown(text);
  if (md === null) throw new PatchError('no markdown block found in LLM output');

  let parsed;
  try {
    parsed = parseSkillMd(md);
  } catch (err) {
    throw new PatchError(`could not parse SKILL.md: ${(err as Error).message}`);
  }
  const newName = parsed.frontmatter.name;
  if (newName !== opts.currentSkill.name) {
    throw new PatchError(
      `skill name mutated by patcher: ${opts.currentSkill.name} → ${String(newName)}`,
    );
  }
  const newDescription =
    typeof parsed.frontmatter.description === 'string'
      ? parsed.frontmatter.description
      : opts.currentSkill.description;

  // 不可变：拷贝 scripts / references map
  const newSkill: Skill = SkillSchema.parse({
    name: opts.currentSkill.name,
    description: newDescription,
    body: parsed.body,
    scripts: { ...opts.currentSkill.scripts },
    references: { ...opts.currentSkill.references },
    sourceDir: opts.currentSkill.sourceDir,
  });

  const violations = validateStructure(opts.currentSkill, newSkill);
  if (violations.length > 0) {
    throw new PatchError('structure guard failed', violations);
  }
  return newSkill;
}

// ---------- internals ----------

function buildSystemPrompt(): string {
  return [
    'You are a careful skill patcher.',
    'Apply the smallest possible diff to the current SKILL.md to address the Delta.',
    'Hard rules:',
    '1. Preserve the YAML frontmatter `name` field exactly.',
    '2. Do NOT remove existing markdown headings; you may add new ones.',
    '3. Do NOT rewrite the file end-to-end; targeted refinements only.',
    '4. Reply ONLY with the revised SKILL.md content (frontmatter + body) inside a ```markdown fence.',
  ].join('\n');
}

function buildUserPrompt(opts: PatchOptions): string {
  const parts: string[] = [];
  parts.push(`# Task`);
  parts.push(`- skill: ${opts.task.skillName}`);
  parts.push(`- changeType: ${opts.task.changeType}`);
  parts.push(`- instruction: ${opts.task.instruction}`);

  parts.push('');
  parts.push(`# Delta to address`);
  if (opts.delta.missingGuidance.length > 0) {
    parts.push(`## missingGuidance`);
    parts.push(opts.delta.missingGuidance.map((s) => `- ${s}`).join('\n'));
  }
  if (opts.delta.misleadingGuidance.length > 0) {
    parts.push(`## misleadingGuidance (rewrite/remove)`);
    parts.push(opts.delta.misleadingGuidance.map((s) => `- ${s}`).join('\n'));
  }
  if (opts.delta.uncoveredPatterns.length > 0) {
    parts.push(`## uncoveredPatterns`);
    parts.push(opts.delta.uncoveredPatterns.map((s) => `- ${s}`).join('\n'));
  }
  if (opts.delta.reusableCode.length > 0) {
    parts.push(`## reusableCode (consider abstracting)`);
    parts.push(opts.delta.reusableCode.map((s) => `- ${s}`).join('\n'));
  }

  if (opts.previousViolations !== undefined && opts.previousViolations.length > 0) {
    parts.push('');
    parts.push(`# Previous audit violations — MUST FIX:`);
    opts.previousViolations.forEach((v, i) => {
      parts.push(`${i + 1}. [${v.severity}] ${v.checkName}: ${v.detail}`);
      if (v.fixHint) parts.push(`   hint: ${v.fixHint}`);
    });
  }

  parts.push('');
  parts.push(`# Current SKILL.md`);
  parts.push('```markdown');
  parts.push(serializeSkillMd(opts.currentSkill));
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
  if (text.startsWith('---')) return text;
  return null;
}
