/**
 * Skill IO - Skill <-> disk serialization + structure guard.
 *
 * Disk layout (one directory per skill):
 *   <skillDir>/
 *     SKILL.md            required: YAML frontmatter (name / description) + markdown body
 *     scripts/*           optional: read into path -> content map
 *     references/*        optional: read into path -> content map
 *
 * Public API:
 *   - parseSkillMd(text) -> { frontmatter, body, headings }
 *   - loadSkill(skillDir) -> Skill
 *   - saveSkill(skill, skillDir) -> void
 *   - validateStructure(oldSkill, newSkill) -> Violation[]
 *   - listHeadings(body) -> string[]
 *
 * Frontmatter tolerance:
 *   - Try standard YAML first
 *   - On failure, fall back to line-by-line `key: value` parsing (first `:` only)
 *     This rescues the common LLM pitfall where description contains an
 *     unquoted colon (e.g. "Final Outcome: a markdown file.").
 *
 * Structure guard:
 *   1. Heading count must not decrease.
 *   2. Original heading set (after numbering normalization) must subset new set.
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

export function parseSkillMd(text: string): ParsedSkillMd {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) {
    throw new Error(
      'SKILL.md missing YAML frontmatter (expected "---\\n...\\n---" header)',
    );
  }
  const fmText = match[1] ?? '';
  const body = match[2] ?? '';

  let fm: unknown;
  try {
    fm = parseYaml(fmText);
  } catch (err) {
    const fallback = parseFrontmatterLineByLine(fmText);
    if (fallback === null) {
      throw new Error(
        `SKILL.md frontmatter YAML parse failed: ${(err as Error).message}`,
      );
    }
    fm = fallback;
  }
  if (fm === null || fm === undefined) {
    throw new Error('SKILL.md frontmatter parsed to empty / null');
  }
  if (typeof fm !== 'object' || Array.isArray(fm)) {
    const fallback = parseFrontmatterLineByLine(fmText);
    if (fallback === null) {
      throw new Error('SKILL.md frontmatter must be a YAML mapping');
    }
    fm = fallback;
  }
  return {
    frontmatter: fm as Record<string, unknown>,
    body,
    headings: listHeadings(body),
  };
}

/**
 * Line-by-line fallback: rescue YAML failures caused by unquoted colons.
 * - Only top-level (no leading whitespace) lines.
 * - Everything after the first ":" becomes the value (verbatim).
 * - Returns null if no `name` field can be recovered.
 */
function parseFrontmatterLineByLine(
  fmText: string,
): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const raw of fmText.split(/\r?\n/)) {
    if (raw.length === 0) continue;
    if (/^\s/.test(raw)) continue;
    const idx = raw.indexOf(':');
    if (idx <= 0) continue;
    const key = raw.slice(0, idx).trim();
    let value = raw.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0) out[key] = value;
  }
  if (typeof out.name !== 'string' || out.name.length === 0) return null;
  return out;
}

/**
 * 抽取 body 内所有 markdown heading 行（带 `#` 前缀）。
 *
 * 关键鲁棒性：
 *   - **跳过 fenced code block 内部的 `#` 行**，避免把示例 markdown / Python 注释
 *     当成 skill 章节标题（实际场景下 SKILL.md 常嵌入示范 prompt 模板，
 *     里面的 `## 职责` 之类不是 skill 章节）。
 *   - 同时识别两种 fence 围栏（backtick 与 tilde）；语言标记任意。
 */
export function listHeadings(body: string): string[] {
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  // 用 charCode 60 = '<' / 96 = '`' / 126 = '~' 避免源码里出现裸 fence
  const BACK = String.fromCharCode(96);
  const TIL = '~';
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const trimmedStart = line.replace(/^\s{0,3}/, '');
    let marker = '';
    if (trimmedStart.startsWith(BACK + BACK + BACK)) marker = BACK;
    else if (trimmedStart.startsWith(TIL + TIL + TIL)) marker = TIL;
    if (marker !== '') {
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    if (/^#{1,6}\s+\S/.test(line)) out.push(line.trim());
  }
  return out;
}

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

export function saveSkill(skill: Skill, skillDir: string): void {
  SkillSchema.parse(skill);
  fs.mkdirSync(skillDir, { recursive: true });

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
 * Heading normalization: keep `#` level prefix; strip leading numbering and
 * separator characters; collapse whitespace. Tolerates LLM renumbering
 * (e.g. "## 1. Phase 0" -> "## 2. Phase 0" still matches).
 *
 * Strips prefixes:  1. / 1.2 / 1.2.3 / 1) / (1) / fullwidth (1)/(2) / 1, ideographic comma /
 *                   trailing colons - em dashes etc.
 */
export function normalizeHeading(heading: string): string {
  const m = /^(#{1,6})\s+([\s\S]*)$/.exec(heading.trim());
  if (!m) return heading.trim();
  const level = m[1] ?? '';
  let text = (m[2] ?? '').trim();

  // 1) Strip leading numbering tokens.
  text = text.replace(
    /^[(\uFF08]?\d+(?:\.\d+)*[.)\uFF09\u3001:\uFF1A\-\u2014]?\s*/,
    '',
  );
  // 2) Strip ASCII parenthesised annotations: (C2), (HARD-GATE), ...
  text = text.replace(/\([^()]*\)/g, '');
  // 3) Strip fullwidth parenthesised annotations.
  text = text.replace(/\uFF08[^\uFF08\uFF09]*\uFF09/g, '');
  // 4) Strip em-dash / en-dash sub-clauses (everything after them).
  text = text.replace(/\s*[\u2014\u2013]{1,2}.*$/, '');
  text = text.replace(/\s*--\s.*$/, '');
  // 5) Lowercase ASCII to tolerate case tweaks.
  text = text.toLowerCase();
  // 6) Collapse whitespace and strip trailing punctuation noise.
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/[\s.,;:\-\u2014\u2013]+$/u, '');
  return `${level} ${text}`;
}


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
      detail: `heading count decreased: ${oldHeadings.length} -> ${newHeadings.length}`,
      fixHint:
        'preserve all existing markdown headings; you may add new ones, but must not remove any.',
    });
  }

  const newNorm = new Set(newHeadings.map(normalizeHeading));
  const missing = oldHeadings.filter((h) => !newNorm.has(normalizeHeading(h)));
  if (missing.length > 0) {
    violations.push({
      checkId: 'structure-section-loss',
      checkName: 'StructureSectionLoss',
      severity: 'critical',
      detail: `original section(s) removed: ${missing.join(' | ')}`,
      fixHint:
        'restore all original headings (semantically equivalent text after the leading numbering is allowed).',
    });
  }

  return violations;
}

/**
 * 抽取 body 中以指定 heading 起始的整个章节（直到下一个 同级或更高级 heading）。
 * 返回包含 heading 自身那行 + 章节内容的字符串；找不到时返回 null。
 *
 * 与 listHeadings 一致：跳过 fenced code block 内的 `#` 行。
 */
export function extractSection(body: string, heading: string): string | null {
  const lines = body.split(/\r?\n/);
  const target = heading.trim();
  const targetLevelMatch = /^(#{1,6})\s/.exec(target);
  if (!targetLevelMatch) return null;
  const targetLevel = (targetLevelMatch[1] ?? '').length;

  const BACK = String.fromCharCode(96);
  const TIL = '~';
  const inFence: boolean[] = new Array(lines.length).fill(false);
  let f = false;
  let fchar = '';
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trimEnd();
    const trimmedStart = line.replace(/^\s{0,3}/, '');
    let marker = '';
    if (trimmedStart.startsWith(BACK + BACK + BACK)) marker = BACK;
    else if (trimmedStart.startsWith(TIL + TIL + TIL)) marker = TIL;
    if (marker !== '') {
      if (!f) { f = true; fchar = marker; }
      else if (marker === fchar) { f = false; fchar = ''; }
      inFence[i] = false;
      continue;
    }
    inFence[i] = f;
  }

  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i]) continue;
    if ((lines[i] ?? '').trim() === target) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (inFence[i]) continue;
    const m = /^(#{1,6})\s+\S/.exec(lines[i] ?? '');
    if (m && (m[1] ?? '').length <= targetLevel) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}
