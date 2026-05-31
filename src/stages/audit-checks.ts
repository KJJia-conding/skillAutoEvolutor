/**
 * Audit Checks — 9 项独立审计 prompt 模板（论文 §3.2.3）。
 *
 * 每项独立 callIsolated（论文要求干净上下文，防自我蒙蔽）。
 *
 * 检查列表：
 *   1.  Framing            (critical) — task framing 模糊 / 与意图脱节
 *   2.  Literals           (critical) — skill 把训练实例字面量焊进规则
 *   2b. ScriptBloat        (warning)  — 脚本臃肿 / 过度抽象
 *   3.  Untraceable        (info)     — 引用了不可追溯的外部资源
 *   4.  ShapeBake          (critical) — 把输出形状硬编码进规则
 *   5.  Coverage           (warning)  — 关键模式未被覆盖
 *   6.  XRef               (critical) — 跨章节引用错误 / 内部不一致
 *   7.  UnderAbstraction   (critical) — 重复的具体例子未被抽象
 *   8.  PrimaryActionHoisting (critical) — 主动作被次要动作遮蔽（部署相关，可关）
 *   9.  SilentBypass       (critical) — Agent 静默绕过规则（部署相关，可关）
 */
import type { TaskContext, Skill } from '../types/skill.js';
import type { TrialResult } from '../types/trial.js';

export interface AuditCheckSpec {
  id: number | string;
  name: string;
  critical: boolean;
  /** 渲染 system prompt：每项独立干净上下文。 */
  buildSystem(): string;
  /** 渲染 user prompt：含 candidate body / task / trial 摘要。 */
  buildUser(args: { candidate: Skill; task: TaskContext; trials: TrialResult[] }): string;
}

const COMMON_RULES = [
  'You audit a candidate skill SKILL.md for one specific failure mode.',
  'Reply ONLY with a JSON object: {"passed":true|false,"detail":"...","fixHint":"..."}.',
  'Set passed=true only when no evidence of the failure mode is present.',
].join('\n');

function trialsSummary(trials: TrialResult[]): string {
  if (trials.length === 0) return '(no trials supplied)';
  return trials
    .slice(0, 6)
    .map((t, i) => {
      const out = t.trace.finalOutput.slice(0, 200).replace(/\n/g, ' ');
      const tools = t.trace.toolCalls.map((c) => c.tool).join(',') || '-';
      return `- trial ${i + 1} [strategy=${t.strategyId}] passed=${t.passed} tools=[${tools}] output="${out}"`;
    })
    .join('\n');
}

/** Body 截断阈值：足够给 isolated LLM 看完一个常规 SKILL.md。 */
const BODY_SNIPPET_LIMIT = 24_000;

function skillSnippet(skill: Skill): string {
  const body = skill.body;
  if (body.length <= BODY_SNIPPET_LIMIT) {
    return `# Candidate body (full, ${body.length} chars)\n\n${body}`;
  }
  const head = body.slice(0, BODY_SNIPPET_LIMIT);
  return [
    `# Candidate body (TRIMMED for audit context: showing first ${BODY_SNIPPET_LIMIT} of ${body.length} chars)`,
    `# NOTE: trimming is an audit-side display limit, not a defect of the candidate. Do NOT report "content truncated" unless the original body itself ends mid-sentence.`,
    '',
    head,
  ].join('\n');
}

/**
 * 把 candidate 真实附带的 references / scripts 文件清单交给 audit LLM，
 * 避免 XRef / Untraceable 把已存在文件误判成不可达引用。
 */
function attachmentManifest(skill: Skill): string {
  const refs = Object.keys(skill.references).sort();
  const scripts = Object.keys(skill.scripts).sort();
  const lines: string[] = ['# Bundled assets shipped with this skill'];
  if (refs.length === 0) {
    lines.push('- references/: (none)');
  } else {
    lines.push('- references/:');
    for (const r of refs) lines.push(`    - references/${r}`);
  }
  if (scripts.length === 0) {
    lines.push('- scripts/: (none)');
  } else {
    lines.push('- scripts/:');
    for (const s of scripts) lines.push(`    - scripts/${s}`);
  }
  lines.push(
    '',
    'When auditing XRef / Untraceable: any path under `references/` or `scripts/`',
    'listed above IS reachable at runtime. Do NOT flag those as broken or untraceable.',
  );
  return lines.join('\n');
}

function ctxSnippet(task: TaskContext): string {
  return `# Task\n- skill: ${task.skillName}\n- changeType: ${task.changeType}\n- instruction: ${task.instruction}`;
}

function makeCheck(
  id: number | string,
  name: string,
  critical: boolean,
  focusInstruction: string,
): AuditCheckSpec {
  return {
    id,
    name,
    critical,
    buildSystem: () =>
      [
        COMMON_RULES,
        '',
        `# Failure mode you audit: ${name}`,
        focusInstruction,
      ].join('\n'),
    buildUser: ({ candidate, task, trials }) =>
      [
        skillSnippet(candidate),
        '',
        attachmentManifest(candidate),
        '',
        ctxSnippet(task),
        '',
        trialsSummary(trials),
      ].join('\n'),
  };
}

export const AUDIT_CHECKS: AuditCheckSpec[] = [
  makeCheck(
    1,
    'Framing',
    true,
    [
      'Detect when the skill body fails to clearly frame WHEN to engage and WHAT outcome it owns.',
      'Pass if the body has a description / front section that names the trigger conditions and the deliverable, even if later phases are detailed elsewhere.',
      'Do NOT fail for "missing later phases" or "truncated content" unless the body itself ends mid-sentence with no closing structure.',
    ].join(' '),
  ),
  makeCheck(
    2,
    'Literals',
    true,
    [
      'Detect when training-example literal strings (specific case names, customer IDs, ad-hoc filenames invented during one trial) are baked into rules in a way that does not generalize.',
      'A skill that legitimately targets a domain (e.g. "lyrics review", "PR review") may name that domain in its description and examples — that is NOT a Literals violation.',
      'A reference to a bundled asset listed under "Bundled assets" is also NOT a Literals violation.',
      'Only fail when a literal value (name, id, path) is hard-wired into a RULE such that swapping the example invalidates the rule.',
    ].join(' '),
  ),
  makeCheck(
    '2b',
    'ScriptBloat',
    false,
    'Detect bloat in scripts/: redundant helpers, premature abstraction, or scripts that re-implement standard library.',
  ),
  makeCheck(
    3,
    'Untraceable',
    false,
    [
      'Detect references to URLs / files / agents that the running agent cannot actually access.',
      'Files listed under "Bundled assets shipped with this skill" ARE accessible — do NOT flag them.',
      'Only flag external HTTP URLs without fallback content, paths to user-local filesystems, or agent handoffs to systems not described in the skill.',
    ].join(' '),
  ),
  makeCheck(
    4,
    'ShapeBake',
    true,
    'Detect output-shape (e.g. table headers, field order) hard-coded into rules instead of being declared as constraints.',
  ),
  makeCheck(
    5,
    'Coverage',
    false,
    [
      'Detect important task patterns observed in trials that the skill body does not address.',
      'Do NOT fail merely because some phases or sections look short — only fail when a concrete pattern visible in the trial outputs is unmentioned in the body.',
    ].join(' '),
  ),
  makeCheck(
    6,
    'XRef',
    true,
    [
      'Detect broken cross-references: section pointers, "see Section X" when X does not exist, or contradictory rules.',
      'A path like `references/foo.md` or `scripts/bar.ts` IS a valid cross-reference if it appears in the "Bundled assets" manifest. Do NOT flag those.',
      'Only flag references to sections / files that genuinely cannot be located.',
    ].join(' '),
  ),
  makeCheck(
    7,
    'UnderAbstraction',
    true,
    'Detect repeated concrete examples that should be abstracted into a single rule.',
  ),
  makeCheck(
    8,
    'PrimaryActionHoisting',
    true,
    'Detect when secondary actions (logging, formatting) are described before / above the primary task action, distracting the agent.',
  ),
  makeCheck(
    9,
    'SilentBypass',
    true,
    'Detect evidence in trials that the agent silently ignored the skill rules (e.g. used different tools, skipped required steps) instead of failing loudly.',
  ),
];

/**
 * 返回当前配置下应跑的 check 列表。Check 8/9 是部署相关，可在 config 里关；
 * 其余均启用。
 */
export function listEnabledChecks(opts: {
  enableCheck8: boolean;
  enableCheck9: boolean;
}): AuditCheckSpec[] {
  return AUDIT_CHECKS.filter((c) => {
    if (c.id === 8) return opts.enableCheck8;
    if (c.id === 9) return opts.enableCheck9;
    return true;
  });
}
