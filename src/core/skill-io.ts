/**
 * Skill IO — Skill 与磁盘的双向序列化 + 结构守护。
 *
 * 磁盘布局（每个 skill 一个目录）：
 *   <skillDir>/
 *     SKILL.md            必填，含 YAML frontmatter（name / description）+ markdown 正文
 *     scripts/*           可选，全部读入 path → content map
 *     references/*        可选，全部读入 path → content map
 *
 * 公开 API：
 *   - parseSkillMd(text) → { frontmatter, body, headings }
 *   - loadSkill(skillDir) → Skill
 *   - saveSkill(skill, skillDir) → void
 *   - validateStructure(oldSkill, newSkill) → Violation[]（结构守护）
 *   - listHeadings(body) → string[]
 *
 * 结构守护规则（参考 music-skills-eval_new/automation/skill_modifier._validate_structure）：
 *   1. 标题数不能减少
 *   2. 旧 SKILL.md 中所有 markdown 标题集合必须 ⊆ 新的（原章节不消失）
 *
 * 违反返回 Violation[]，由调用方决定是否抛错。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { load as parseYaml } from 'js-yaml';
import { dump as dumpYaml } from 'js-yaml';
import { SkillSchema, type Skill } from '../types/skill.js';
import type { Violation } from '../types/audit.js';

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export interface ParsedSkillMd {
  frontmatter: Record<string, unknown>;
  body: string;
  headings: string[];
}

/**
 * 解析 SKILL.md：必须有 YAML frontmatter；body 为 frontmatter 之后的全部内容。
 * headings 收集所有 `#` 开头的标题行（含层级前缀）。
 */
export function parseSkillMd(text: string): ParsedSkillMd {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) {
    throw new Error(
      'SKILL.md missing YAML frontmatter (expected "---\\n...\\n---" header)',
    );
  }
  const fmText = match[1] ?? '';
  const body = match[2] ?? '';
  const fm = parseYaml(fmText);
  if (fm === null || fm === undefined) {
    throw new Error('SKILL.md frontmatter parsed to empty / null');
  }
  if (typeof fm !== 'object' || Array.isArray(fm)) {
    throw new Error('SKILL.md frontmatter must be a YAML mapping');
  }
  return {
    frontmatter: fm as Record<string, unknown>,
    body,
    headings: listHeadings(body),
  };
}

/** 提取所有 markdown 标题（保留 `#` 层级 + 文本，去除尾随空白）。 */
export function listHeadings(body: string): string[] {
  const out: string[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^#{1,6}\s+\S/.test(line)) out.push(line.trim());
  }
  return out;
}

/** 递归列出目录下所有文件（相对路径），跳过空目录。 */
function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const result: string[] = [];
  const stack: string[] = [''];
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    const abs = path.join(dir, rel);
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(abs)) {
        stack.push(path.join(rel, entry));
      }
    } else if (stat.isFile()) {
      result.push(rel.split(path.sep).join('/'));
    }
  }
  return result.sort();
}

/**
 * 从磁盘加载 Skill。
 *
 * @throws 当 SKILL.md 缺失 / frontmatter 缺失 / name 缺失时。
 */
export function loadSkill(skillDir: string): Skill {
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) {
    throw new Error(`SKILL.md not found at ${skillMdPath}`);
  }
  const raw = fs.readFileSync(skillMdPath, 'utf-8');
  const { frontmatter, body } = parseSkillMd(raw);
  const name = frontmatter.name;
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('SKILL.md frontmatter must include non-empty `name`');
  }
  const description =
    typeof frontmatter.description === 'string' ? frontmatter.description : '';

  const scripts: Record<string, string> = {};
  const refs: Record<string, string> = {};
  for (const rel of listFilesRecursive(path.join(skillDir, 'scripts'))) {
    scripts[rel] = fs.readFileSync(
      path.join(skillDir, 'scripts', rel),
      'utf-8',
    );
  }
  for (const rel of listFilesRecursive(path.join(skillDir, 'references'))) {
    refs[rel] = fs.readFileSync(
      path.join(skillDir, 'references', rel),
      'utf-8',
    );
  }

  const skill: Skill = {
    name,
    description,
    body,
    scripts,
    references: refs,
    sourceDir: skillDir,
  };
  return SkillSchema.parse(skill);
}

/**
 * 把 Skill 写回磁盘。会创建必要目录并完整覆盖现有文件。
 * 调用方应在调用前完成结构守护校验。
 */
export function saveSkill(skill: Skill, skillDir: string): void {
  SkillSchema.parse(skill);
  fs.mkdirSync(skillDir, { recursive: true });

  // 序列化 SKILL.md：frontmatter + body
  const fm: Record<string, unknown> = {
    name: skill.name,
    description: skill.description,
  };
  const fmText = dumpYaml(fm, { lineWidth: 1000, noRefs: true }).trimEnd();
  const md = `---\n${fmText}\n---\n${skill.body.startsWith('\n') ? '' : '\n'}${skill.body}`;
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), md, 'utf-8');

  writeMap(path.join(skillDir, 'scripts'), skill.scripts);
  writeMap(path.join(skillDir, 'references'), skill.references);
}

function writeMap(targetDir: string, entries: Record<string, string>): void {
  const keys = Object.keys(entries);
  if (keys.length === 0) return;
  fs.mkdirSync(targetDir, { recursive: true });
  for (const rel of keys) {
    const abs = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, entries[rel] ?? '', 'utf-8');
  }
}

/**
 * 结构守护：标题数不能减少、原标题集合必须 ⊆ 新的。
 *
 * 返回违规列表（空 = 通过）。violations 用统一的 Violation 类型，便于
 * 上游模块（skill_modifier / skill_patcher）累加到 audit feedback。
 */
export function validateStructure(
  oldSkill: Skill,
  newSkill: Skill,
): Violation[] {
  const oldHeadings = listHeadings(oldSkill.body);
  const newHeadings = listHeadings(newSkill.body);
  const violations: Violation[] = [];

  if (newHeadings.length < oldHeadings.length) {
    violations.push({
      checkId: 'structure-heading-count',
      checkName: 'StructureHeadingCount',
      severity: 'critical',
      detail: `heading count decreased: ${oldHeadings.length} → ${newHeadings.length}`,
      fixHint:
        'preserve all existing markdown headings; you may add new ones, but must not remove any.',
    });
  }

  const newSet = new Set(newHeadings);
  const missing = oldHeadings.filter((h) => !newSet.has(h));
  if (missing.length > 0) {
    violations.push({
      checkId: 'structure-section-loss',
      checkName: 'StructureSectionLoss',
      severity: 'critical',
      detail: `original section(s) removed: ${missing.join(' | ')}`,
      fixHint:
        'restore all original headings verbatim; rephrasing or merging is forbidden.',
    });
  }

  return violations;
}
