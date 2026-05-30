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

function skillSnippet(skill: Skill): string {
  const body = skill.body.slice(0, 1800);
  return `# Candidate body\n\n${body}`;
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
      [skillSnippet(candidate), '', ctxSnippet(task), '', trialsSummary(trials)].join(
        '\n',
      ),
  };
}

export const AUDIT_CHECKS: AuditCheckSpec[] = [
  makeCheck(
    1,
    'Framing',
    true,
    'Detect when the skill body fails to clearly frame WHEN to engage and WHAT outcome it owns.',
  ),
  makeCheck(
    2,
    'Literals',
    true,
    'Detect when training-example literal strings (specific names, IDs, paths) are baked into rules in a way that does not generalize.',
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
    'Detect references to URLs / files / agents that the running agent cannot actually access.',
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
    'Detect important task patterns observed in trials that the skill body does not address.',
  ),
  makeCheck(
    6,
    'XRef',
    true,
    'Detect broken cross-references: section pointers, “see Section X” when X does not exist, or contradictory rules.',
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
