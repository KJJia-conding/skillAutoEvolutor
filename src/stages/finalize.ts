/**
 * Finalize — 多轮接受版本中选最优 v* + violations → Delta 转换。
 *
 * 评分函数（论文 §3.3 第 14 步等价）：
 *   score = 0.5 * passRate + 0.2 * costScore + 0.3 * auditWarningScore
 *     - passRate           = 通过的 trial 比例
 *     - costScore          = 1 - normalizedTokens（越少越好）
 *     - auditWarningScore  = 1 - (warningCount / maxWarnings)
 *
 * 平分时取 iteration 编号最小的（确定性）。
 *
 * 同时导出 violationsToDelta：把 audit 违规列表映射回 Delta，供 audit-loop
 * 内的 patch retry 使用。
 *
 * 参考 music-skills-eval_new/automation/finalize.py。
 */
import type { Skill } from '../types/skill.js';
import type { VersionRecord } from '../types/version.js';
import type { Violation } from '../types/audit.js';
import type { Delta } from '../types/delta.js';

export class NoAcceptedSkillError extends Error {
  constructor() {
    super('finalize: no accepted skill versions to choose from');
    this.name = 'NoAcceptedSkillError';
  }
}

export interface FinalizeResult {
  skill: Skill;
  record: VersionRecord;
  score: number;
  /** 每个版本的明细评分，便于 REPORT.md 展示。 */
  scores: Array<{ iteration: number; score: number; breakdown: ScoreBreakdown }>;
}

export interface ScoreBreakdown {
  passRate: number;
  costScore: number;
  auditWarningScore: number;
  raw: { passedTrials: number; totalTrials: number; tokensUsed: number; warnings: number };
}

const W_PASS = 0.5;
const W_COST = 0.2;
const W_AUDIT = 0.3;

/**
 * 选最优版本。
 *
 * @throws NoAcceptedSkillError 当 records 为空。
 */
export function finalize(records: VersionRecord[]): FinalizeResult {
  if (records.length === 0) throw new NoAcceptedSkillError();

  // 找最大 tokensUsed 用于 cost 归一化（避免除 0）
  const maxTokens = Math.max(...records.map((r) => r.tokensUsed), 1);
  const maxWarnings = Math.max(
    ...records.map((r) => r.auditResult.violations.length),
    1,
  );

  const breakdowns = records.map((r) => scoreOne(r, maxTokens, maxWarnings));

  // 选最高分；平分取 iteration 最小者
  let best = 0;
  for (let i = 1; i < records.length; i++) {
    const a = breakdowns[best] as { score: number };
    const b = breakdowns[i] as { score: number };
    if (b.score > a.score) {
      best = i;
    } else if (b.score === a.score) {
      const ai = (records[best] as VersionRecord).iteration;
      const bi = (records[i] as VersionRecord).iteration;
      if (bi < ai) best = i;
    }
  }
  const winner = records[best] as VersionRecord;
  const winnerScore = (breakdowns[best] as { score: number }).score;

  return {
    skill: winner.skillSnapshot,
    record: winner,
    score: winnerScore,
    scores: records.map((r, i) => ({
      iteration: r.iteration,
      score: (breakdowns[i] as { score: number }).score,
      breakdown: (breakdowns[i] as { breakdown: ScoreBreakdown }).breakdown,
    })),
  };
}

function scoreOne(
  r: VersionRecord,
  maxTokens: number,
  maxWarnings: number,
): { score: number; breakdown: ScoreBreakdown } {
  const total = r.trialResults.length;
  const passed = r.trialResults.filter((t) => t.passed).length;
  const passRate = total === 0 ? 0 : passed / total;
  const costScore = 1 - r.tokensUsed / maxTokens;
  const warnings = r.auditResult.violations.length;
  const auditWarningScore = 1 - warnings / maxWarnings;
  const score =
    W_PASS * passRate + W_COST * costScore + W_AUDIT * auditWarningScore;
  return {
    score,
    breakdown: {
      passRate,
      costScore,
      auditWarningScore,
      raw: { passedTrials: passed, totalTrials: total, tokensUsed: r.tokensUsed, warnings },
    },
  };
}

/**
 * 把 audit violations 映射回 Delta，供 audit-loop 内的 patch retry 使用。
 *
 * 映射规则：
 *   - critical 违规：fixHint → missingGuidance（指引层缺失）
 *                    detail → uncoveredPatterns（行为层未覆盖）
 *   - warning：detail → uncoveredPatterns（指出新模式）
 *   - script bloat / shape bake：detail → reusableCode（提示抽象）
 *   - info（含 audit 异常）：忽略，不写入 Delta
 *
 * 返回的 Delta 可直接喂给 skill_patcher.patch 做下一轮修补。
 */
export function violationsToDelta(violations: Violation[]): Delta {
  const missingGuidance: string[] = [];
  const misleadingGuidance: string[] = [];
  const uncoveredPatterns: string[] = [];
  const reusableCode: string[] = [];

  for (const v of violations) {
    if (v.severity === 'info') continue;

    // ScriptBloat / ShapeBake 提示抽象
    if (v.checkId === '2b' || v.checkId === 4) {
      reusableCode.push(`[${v.checkName}] ${v.detail}`);
    }

    if (v.severity === 'critical') {
      if (v.fixHint && v.fixHint.length > 0) {
        missingGuidance.push(`[${v.checkName}] ${v.fixHint}`);
      }
      if (v.detail && v.detail.length > 0) {
        // ShapeBake 已进入 reusableCode，避免重复
        if (v.checkId !== 4) uncoveredPatterns.push(`[${v.checkName}] ${v.detail}`);
      }
    } else {
      // warning
      if (v.detail && v.detail.length > 0 && v.checkId !== '2b') {
        uncoveredPatterns.push(`[${v.checkName}] ${v.detail}`);
      }
    }
  }

  return {
    missingGuidance,
    misleadingGuidance,
    uncoveredPatterns,
    reusableCode,
    sourceTraceIds: [],
  };
}
