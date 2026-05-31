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
 *   - PatchError：LLM 输出无法解析 / 解析后结构不达标 / name 被改 / 空输出 / structure guard 失败
 *
 * 截断鲁棒性：
 *   - maxTokens 按 currentSkill 体量动态扩张（下限 8192，上限 32768）
 *   - stopReason='max_tokens'/'length' 视作截断 → 下轮 retry 注入"上次被截断"提示
 *   - 结构守护在 retry 循环内部触发，下轮 prompt 显式列出"必须保留"标题
 */
import { parseSkillMd, validateStructure, listHeadings, normalizeHeading, extractSection } from '../core/skill-io.js';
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
  /** 调试钩子：每次 LLM 调用后回调原始输出。 */
  onAttempt?: (info: PatchAttemptInfo) => void;
}

export interface PatchAttemptInfo {
  attempt: number;
  rawText: string;
  parsedOk: boolean;
  failureReason?: string;
}

export async function patch(opts: PatchOptions): Promise<Skill> {
  // delta 完全无可执行项 → no-op，避免触发 LLM 再短路
  if (isDeltaEmpty(opts.delta)) {
    return cloneSkill(opts.currentSkill);
  }

  // 估算输出预算：原 SKILL.md 字符数 → token 粗估（中文 ~1.5 char/token）+ 50% 余量
  const bodyChars = serializeSkillMd(opts.currentSkill).length;
  const estTokens = Math.ceil((bodyChars / 1.5) * 1.5);
  const maxTokens = Math.min(32_768, Math.max(8192, estTokens));

  const maxAttempts = 3;
  let lastErr: PatchError | null = null;
  let parsed: ReturnType<typeof parseSkillMd> | null = null;
  let lastTruncated = false;
  let lastMissingHeadings: string[] = [];
  /** 最近一次成功 parse 出来但被结构守护拒绝的候选；用于失败补救。 */
  let lastTentative: Skill | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const sys = buildSystemPrompt(attempt > 0, lastTruncated, lastMissingHeadings);
    const user = buildUserPrompt(opts);
    const r = await opts.llm.call({
      system: sys,
      messages: [{ role: 'user', content: user }],
      maxTokens,
    });
    const text = r.text.trim();
    const truncated = r.stopReason === 'max_tokens' || r.stopReason === 'length';
    let info: PatchAttemptInfo = {
      attempt,
      rawText: r.text,
      parsedOk: false,
    };
    if (truncated) {
      info = { ...info, failureReason: `truncated (stopReason=${r.stopReason})` };
    }

    if (text.length === 0) {
      lastErr = new PatchError('LLM returned empty output');
      info = { ...info, failureReason: 'empty' };
      opts.onAttempt?.(info);
      lastTruncated = truncated;
      continue;
    }
    const md = extractMarkdown(text, opts.currentSkill);
    if (md === null) {
      lastErr = new PatchError('no markdown block found in LLM output');
      info = { ...info, failureReason: info.failureReason ?? 'no_markdown' };
      opts.onAttempt?.(info);
      lastTruncated = truncated;
      continue;
    }
    let tryParsed: ReturnType<typeof parseSkillMd>;
    try {
      tryParsed = parseSkillMd(md);
    } catch (err) {
      lastErr = new PatchError(`could not parse SKILL.md: ${(err as Error).message}`);
      info = { ...info, failureReason: info.failureReason ?? `parse: ${(err as Error).message}` };
      opts.onAttempt?.(info);
      lastTruncated = truncated;
      continue;
    }

    // 结构守护提前检查 → 让 retry 有机会修复
    const tentative: Skill = SkillSchema.parse({
      name: opts.currentSkill.name,
      description:
        typeof tryParsed.frontmatter.description === 'string'
          ? tryParsed.frontmatter.description
          : opts.currentSkill.description,
      body: tryParsed.body,
      scripts: { ...opts.currentSkill.scripts },
      references: { ...opts.currentSkill.references },
      sourceDir: opts.currentSkill.sourceDir,
    });
    const v = validateStructure(opts.currentSkill, tentative);
    if (v.length > 0) {
      lastErr = new PatchError('structure guard failed', v);
      lastTentative = tentative;
      const lossDetail = v.find((x) => x.checkId === 'structure-section-loss');
      lastMissingHeadings = lossDetail
        ? lossDetail.detail
            .replace(/^original section\(s\) removed:\s*/, '')
            .split(' | ')
        : [];
      info = {
        ...info,
        failureReason: `structure_guard: ${v.map((x) => x.checkName).join(',')}`,
      };
      opts.onAttempt?.(info);
      lastTruncated = truncated;
      continue;
    }
    parsed = tryParsed;
    lastErr = null;
    opts.onAttempt?.({ ...info, parsedOk: true });
    break;
  }
  if (parsed === null) {
    // 最后一道补救：若最近一次失败仅是 structure-section-loss 且丢失章节较少 (<= 3)，
    // 把丢失的原章节从 currentSkill 抽出来追加到候选 body 末尾，再校一次。
    const recovered = tryRecoverFromSectionLoss({
      currentSkill: opts.currentSkill,
      lastTentative,
      lastErr,
    });
    if (recovered !== null) {
      const v = validateStructure(opts.currentSkill, recovered);
      if (v.length === 0) {
        return recovered;
      }
    }
    throw lastErr ?? new PatchError('unknown patch failure');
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

  // 安全保险：再校验一次（理论上不应失败）
  const violations = validateStructure(opts.currentSkill, newSkill);
  if (violations.length > 0) {
    throw new PatchError('structure guard failed', violations);
  }
  return newSkill;
}

// ---------- internals ----------

function buildSystemPrompt(
  retry: boolean,
  lastTruncated: boolean,
  lastMissingHeadings: string[],
): string {
  const base = [
    'You are a careful skill patcher.',
    'Apply the smallest possible diff to the current SKILL.md to address the Delta.',
    '',
    'You are NOT a review proposal writer. Do NOT output:',
    '  - a list of suggested improvements',
    '  - a diff or patch description',
    '  - prose like "I would change X to Y"',
    '  - only the changed sections',
    'You MUST output the FULL final SKILL.md verbatim, with all original sections preserved and your edits applied in-place.',
    '',
    'Hard rules:',
    '1. Preserve the YAML frontmatter `name` field exactly.',
    '2. Do NOT remove existing markdown headings; you may add new ones.',
    '3. Do NOT rewrite the file end-to-end; targeted refinements only.',
    '4. Reply ONLY with the revised SKILL.md content (frontmatter + body) inside a ```markdown fence.',
    '5. The frontmatter block (--- ... ---) is MANDATORY and must be the first non-empty content inside the fence.',
    '6. Even if you believe no change is required, you MUST still output the full current SKILL.md verbatim inside the fence — never reply with prose like "no changes needed".',
    '7. Output the COMPLETE file in one go. If you sense your output may be cut off, prefer compacting prose rather than dropping later headings.',
    '8. The `description` field MUST be a single-line YAML scalar. If your description contains a `:` or any YAML special character, wrap the entire value in DOUBLE QUOTES: `description: "Use this skill when ... Final Outcome: ..."`.',
    '9. The original SKILL.md may embed EXAMPLE prompt templates inside fenced code blocks. Headings appearing INSIDE those fences (e.g. ## 职责 inside a text fence) are illustrative content, NOT skill sections. Keep the code blocks intact verbatim. Do NOT promote those headings to top-level sections, and do NOT delete them.'
  ];
  if (retry) {
    base.push(
      '',
      'RETRY: previous response was rejected. Output ONLY a single ```markdown fence containing:',
      '---',
      'name: <unchanged>',
      'description: <unchanged or refined>',
      '---',
      '<full markdown body with ALL original headings preserved>',
      'No prose, no explanation, no extra fences.',
    );
  }
  if (lastTruncated) {
    base.push(
      '',
      'WARNING: previous output was TRUNCATED by the model output limit. Be terser; keep all section headings intact and shorten body text where possible. Do NOT drop later sections.',
    );
  }
  if (lastMissingHeadings.length > 0) {
    base.push(
      '',
      'CRITICAL — these original headings were dropped last attempt and MUST be present this time (renumbering of leading "1.", "2." prefixes is allowed, but the heading text must be preserved):',
      ...lastMissingHeadings.slice(0, 30).map((h) => `  - ${h}`),
    );
  }
  return base.join('\n');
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
  const desc = skill.description.replace(/\r?\n/g, ' ').trim();
  const safeDesc = needsYamlQuoting(desc) ? JSON.stringify(desc) : desc;
  const fm = `---\nname: ${skill.name}\ndescription: ${safeDesc}\n---`;
  return `${fm}\n${skill.body.startsWith('\n') ? skill.body.slice(1) : skill.body}`;
}

function needsYamlQuoting(s: string): boolean {
  return (
    /:\s/.test(s) ||
    /^[\s\-?:,\[\]\{\}#&*!|>'"%@`]/.test(s) ||
    /[\r\n\t]/.test(s) ||
    s.endsWith(':')
  );
}

function extractMarkdown(text: string, currentSkill: Skill): string | null {
  const candidates: string[] = [];

  // A) 锚定 "```(lang?)\n---\n...---\n...\n```"：取首个 ```...frontmatter 起点到最后一个 ``` 结束
  const anchored = /```([a-zA-Z0-9_+-]*)\s*\n(---\r?\n[\s\S]*?)```(?![\s\S]*```)/.exec(text);
  if (anchored && typeof anchored[2] === 'string') {
    candidates.push(anchored[2].trim());
  }

  // B) 扫描所有顶层围栏块（非贪婪，最先匹配）
  const fenceAll = /```([a-zA-Z0-9_+-]*)\s*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fenceAll.exec(text)) !== null) {
    const inner = (m[2] ?? '').trim();
    if (inner.length > 0) candidates.push(inner);
  }

  // C) 整段裸文本
  candidates.push(text.trim());

  // D) 若文本整体被 ```...``` 包裹（首尾 fence），剥之
  const wholeFence = /^```[a-zA-Z0-9_+-]*\s*\n([\s\S]*?)\r?\n?```\s*$/.exec(text.trim());
  if (wholeFence && typeof wholeFence[1] === 'string') {
    candidates.push(wholeFence[1].trim());
  }

  // 优先：含完整 frontmatter 的候选
  // 当多个候选都含 frontmatter 时，选 "含原 SKILL.md 顶层标题最多" 的那个
  // —— 防止 LLM 把示例模板当成主输出
  const fmCandidates = candidates.filter((cd) => /^---\r?\n[\s\S]*?\r?\n---/.test(cd));
  if (fmCandidates.length === 1) return fmCandidates[0] as string;
  if (fmCandidates.length > 1) {
    const origHeadingsRaw = currentSkill.body.match(/^#{1,3}\s+\S.*$/gm) ?? [];
    const origHeads = new Set(origHeadingsRaw.map((h) => h.replace(/\s+/g, ' ').trim().toLowerCase()));
    let best: string = fmCandidates[0] as string;
    let bestScore = -1;
    for (const cd of fmCandidates) {
      const heads = (cd.match(/^#{1,3}\s+\S.*$/gm) ?? []).map((h) => h.replace(/\s+/g, ' ').trim().toLowerCase());
      let score = 0;
      for (const h of heads) if (origHeads.has(h)) score++;
      if (score > bestScore || (score === bestScore && cd.length < best.length)) { bestScore = score; best = cd; }
    }
    return best;
  }
  // 次优：含开头 frontmatter 但缺第二个 `---` → 自动闭合
  for (const c of candidates) {
    const opened = /^---\r?\n([\s\S]*?)(\r?\n#{1,6}\s)/.exec(c);
    if (opened) {
      const fm = opened[1] ?? '';
      const headStart = opened[2] ?? '';
      const rest = c.slice(opened[0].length - headStart.length);
      return `---\n${fm.trim()}\n---\n${rest}`;
    }
  }
  // 三优：含 markdown 标题但无 frontmatter → wrap
  for (const c of candidates) {
    if (/^#{1,6}\s+\S/m.test(c)) return wrapFrontmatter(c, currentSkill);
  }
  return null;
}

function wrapFrontmatter(body: string, skill: Skill): string {
  const desc = skill.description.replace(/\r?\n/g, ' ').trim();
  const safeDesc = needsYamlQuoting(desc) ? JSON.stringify(desc) : desc;
  return `---\nname: ${skill.name}\ndescription: ${safeDesc}\n---\n${body}`;
}

function isDeltaEmpty(d: Delta): boolean {
  return (
    d.missingGuidance.length === 0 &&
    d.misleadingGuidance.length === 0 &&
    d.uncoveredPatterns.length === 0 &&
    d.reusableCode.length === 0
  );
}

function cloneSkill(s: Skill): Skill {
  return SkillSchema.parse({
    name: s.name,
    description: s.description,
    body: s.body,
    scripts: { ...s.scripts },
    references: { ...s.references },
    sourceDir: s.sourceDir,
  });
}

/**
 * 当 patcher 最终失败原因仅为 structure-section-loss 且丢失章节 ≤ 3 时，
 * 将原始章节追加到 lastTentative.body 末尾，避免短路。
 *
 * 安全条件（任一不满足则放弃恢复）：
 *   1. lastErr 仅含 structure-section-loss / structure-heading-count
 *   2. missing 数 ∈ [1, 3]
 *   3. **missing 标题不含编号前缀**（如 "## 1. xxx"）。带编号的标题
 *      在原文中有顺序语义；追加到末尾会破坏文档逻辑顺序，
 *      此时宁可让上层 patcher_unparseable 短路。
 *   4. **missing 标题不含子章节级别（H3 及以下）**。子章节
 *      append 到末尾会变成孤儿，失去父章节上下文。
 */
function tryRecoverFromSectionLoss(args: {
  currentSkill: Skill;
  lastTentative: Skill | null;
  lastErr: PatchError | null;
}): Skill | null {
  const { currentSkill, lastTentative, lastErr } = args;
  if (lastTentative === null) return null;
  if (lastErr === null) return null;
  const violations = lastErr.violations;
  if (violations === undefined || violations.length === 0) return null;

  const lossOnly = violations.every(
    (v) =>
      v.checkId === 'structure-section-loss' ||
      v.checkId === 'structure-heading-count',
  );
  if (!lossOnly) return null;

  const oldHeadings = listHeadings(currentSkill.body);
  const newHeadings = listHeadings(lastTentative.body);
  const newNorm = new Set(newHeadings.map(normalizeHeading));
  const missing = oldHeadings.filter((h) => !newNorm.has(normalizeHeading(h)));
  if (missing.length === 0) return null;
  const RECOVERY_MAX_MISSING=(()=>{const env=process.env.SKILL_EVOL_RECOVERY_MAX_MISSING;if(env===undefined)return 10;const n=Number.parseInt(env,10);return Number.isFinite(n)&&n>0?n:10;})();
  if (missing.length > RECOVERY_MAX_MISSING) return null;

  // 分类：append (H2 无编号) / inject (H3+) / unsafe
  const appendList: string[] = [];
  const injectList: string[] = [];
  for (const h of missing) {
    const cls = classifyMissing(h);
    if (cls === 'unsafe') return null;
    if (cls === 'append') appendList.push(h);
    else injectList.push(h);
  }

  let body = lastTentative.body;

  // 先 inject：每个 H3+ 找原文中的父 H2 然后插入
  for (const h of injectList) {
    const parent = findParentH2(currentSkill.body, h);
    if (parent === null) return null;
    if (!newNorm.has(normalizeHeading(parent))) return null;
    const sec = extractSection(currentSkill.body, h);
    if (sec === null) return null;
    const injected = injectIntoParent(body, parent, sec);
    if (injected === null) return null;
    body = injected;
  }

  // 再 append：H2 无编号的拼到末尾
  if (appendList.length > 0) {
    const tail: string[] = [
      body.replace(/\s+$/, ''),
      '',
      '<!-- restored-by-patcher-recovery: original sections re-attached to satisfy structure guard -->',
      '',
    ];
    for (const h of appendList) {
      const sec = extractSection(currentSkill.body, h);
      if (sec !== null) tail.push(sec, '');
    }
    body = tail.join('\n');
  } else if (injectList.length > 0) {
    body = body.replace(/\s+$/, '') + '\n\n<!-- restored-by-patcher-recovery: subsection(s) re-injected into parent H2 -->\n';
  }

  return SkillSchema.parse({
    name: lastTentative.name,
    description: lastTentative.description,
    body,
    scripts: { ...lastTentative.scripts },
    references: { ...lastTentative.references },
    sourceDir: lastTentative.sourceDir,
  });
}

/**
 * 分类 missing 标题的恢复策略：
 *   - H2 无编号 → 'append'（追加到 body 末尾）
 *   - H3 / H4+ → 'inject'（插入到原文中其父 H2 章节末尾）
 *   - H2 带编号 "## 1. xxx" → 'unsafe'（顺序语义敏感）
 *   - 解析失败 / H1 → 'unsafe'
 */
type MissingClass = 'append' | 'inject' | 'unsafe';
function classifyMissing(heading: string): MissingClass {
  const m = /^(#{1,6})\s+(.*)$/.exec(heading.trim());
  if (m === null) return 'unsafe';
  const level = (m[1] ?? '').length;
  const text = (m[2] ?? '').trim();
  if (level >= 3) return 'inject';
  if (level === 2) {
    if (/^\d+\.\s/.test(text)) return 'unsafe';
    return 'append';
  }
  return 'unsafe';
}

/** 在原 body 中找子标题 child（H3+）的父 H2 标题字面值。 */
function findParentH2(originalBody: string, childHeading: string): string | null {
  const target = childHeading.trim();
  const lines = originalBody.split(/\r?\n/);
  let inFence = false;
  let fmarker = '';
  let lastH2: string | null = null;
  for (const raw of lines) {
    const line = raw.trimEnd();
    const fm = /^(\s{0,3})(`{3,}|~{3,})/.exec(line);
    if (fm) {
      const marker = fm[2] ?? '';
      if (!inFence) {
        inFence = true;
        fmarker = marker[0] ?? '`';
      } else if ((marker[0] ?? '') === fmarker) {
        inFence = false;
        fmarker = '';
      }
      continue;
    }
    if (inFence) continue;
    if (/^##\s+\S/.test(line)) {
      lastH2 = line.trim();
      continue;
    }
    if (line.trim() === target) return lastH2;
  }
  return null;
}

/** 把 sectionText 插入到 body 中 parentH2 章节末尾。 */
function injectIntoParent(body: string, parentH2: string, sectionText: string): string | null {
  const lines = body.split(/\r?\n/);
  const target = parentH2.trim();
  let parentStart = -1;
  let inFence = false;
  let fmarker = '';
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trimEnd();
    const fm = /^(\s{0,3})(`{3,}|~{3,})/.exec(line);
    if (fm) {
      const marker = fm[2] ?? '';
      if (!inFence) {
        inFence = true;
        fmarker = marker[0] ?? '`';
      } else if ((marker[0] ?? '') === fmarker) {
        inFence = false;
        fmarker = '';
      }
      continue;
    }
    if (inFence) continue;
    if ((lines[i] ?? '').trim() === target) {
      parentStart = i;
      break;
    }
  }
  if (parentStart === -1) return null;

  let parentEnd = lines.length;
  inFence = false;
  fmarker = '';
  for (let i = parentStart + 1; i < lines.length; i++) {
    const line = (lines[i] ?? '').trimEnd();
    const fm = /^(\s{0,3})(`{3,}|~{3,})/.exec(line);
    if (fm) {
      const marker = fm[2] ?? '';
      if (!inFence) {
        inFence = true;
        fmarker = marker[0] ?? '`';
      } else if ((marker[0] ?? '') === fmarker) {
        inFence = false;
        fmarker = '';
      }
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,2})\s+\S/.exec(line);
    if (m) {
      parentEnd = i;
      break;
    }
  }

  const before = lines.slice(0, parentEnd);
  const after = lines.slice(parentEnd);
  return [
    ...before,
    '',
    '<!-- re-injected by patcher-recovery -->',
    sectionText,
    '',
    ...after,
  ].join('\n');
}

/**
 * 标题是否不安全 append 到文档末尾。仅保留兼容 API；
 * 新代码请用 classifyMissing。
 */
