/**
 * Quality Gate — 三道量化质量门。
 *
 * 三道：
 *   1. new_case_pass_rate ≥ thresh.new_case
 *   2. regression_pass_rate ≥ thresh.regression
 *   3. delta ≥ thresh.delta
 *
 * 任一不过 → 返回 FailureDetail（reason 标识哪道、具体差距），上游据此累入
 * failureHistory 喂下一次 prompt。全过 → { passed: true }。
 *
 * 阈值采用闭区间（>=），与参考项目对齐。
 *
 * 参考 music-skills-eval_new/automation/quality_gate.py。
 */
import type { Config } from '../core/config.js';
import type { EvalResult, FailureDetail } from '../types/version.js';

export interface GateOutcome {
  passed: boolean;
  failure?: FailureDetail;
}

export function check(evalResult: EvalResult, config: Config): GateOutcome {
  const thresh = config.quality_gate.pass_rates;
  const reasons: string[] = [];

  if (evalResult.newCasePassRate < thresh.new_case) {
    reasons.push(
      `new_case_pass_rate ${fmt(evalResult.newCasePassRate)} < ${fmt(thresh.new_case)}`,
    );
  }
  if (evalResult.regressionPassRate < thresh.regression) {
    reasons.push(
      `regression_pass_rate ${fmt(evalResult.regressionPassRate)} < ${fmt(thresh.regression)}`,
    );
  }
  if (evalResult.delta < thresh.delta) {
    reasons.push(`delta ${fmt(evalResult.delta)} < ${fmt(thresh.delta)}`);
  }

  if (reasons.length === 0) return { passed: true };

  const failure: FailureDetail = {
    reason: reasons.join('; '),
    failedCaseIds: evalResult.failedCaseIds,
    expectedVsActual: [],
    attemptedAt: new Date().toISOString(),
  };
  return { passed: false, failure };
}

function fmt(n: number): string {
  return Number.isFinite(n) ? n.toFixed(3) : String(n);
}
