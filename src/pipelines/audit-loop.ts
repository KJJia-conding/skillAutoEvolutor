/**
 * Audit Loop — patch + audit 内循环（论文 §3.3 step 11-13）。
 *
 * 流程：
 *   for attempt in 0..maxAuditRetries:
 *     candidate = patch(current, delta, ..., previousViolations=lastViolations)
 *     audit_result = audit(candidate, ...)
 *     if passed: return { candidate, audit_result }
 *     if not passed:
 *       if criticalSet 与上次相同 → 短路（无进展）
 *       else: lastViolations = audit_result.violations; delta = violations_to_delta(violations)
 *   return short-circuit reason
 *
 * 短路原因（与参考项目对齐）：
 *   - patcher_unparseable：patch 抛 PatchError（含 LLM 解析失败 / 结构守护失败）
 *   - audit_no_progress：critical 集合不变
 *   - audit_exhausted：达到重试上限仍未通过
 *   - audit_error：audit 调用本身异常
 */
import * as auditor from '../stages/auditor.js';
import * as skillPatcher from '../stages/skill-patcher.js';
import { PatchError } from '../stages/skill-patcher.js';
import { violationsToDelta } from '../stages/finalize.js';
import type { LlmClient } from '../core/llm-client.js';
import type { Config } from '../core/config.js';
import type { Skill, TaskContext } from '../types/skill.js';
import type { Delta } from '../types/delta.js';
import type { TrialResult } from '../types/trial.js';
import type { AuditResult, Violation } from '../types/audit.js';

export type AuditLoopOutcome =
  | {
      kind: 'accepted';
      skill: Skill;
      auditResult: AuditResult;
      attempts: number;
    }
  | {
      kind: 'short_circuit';
      reason:
        | 'patcher_unparseable'
        | 'audit_no_progress'
        | 'audit_exhausted'
        | 'audit_error';
      lastSkill: Skill | null;
      lastViolations: Violation[];
      attempts: number;
      /** 短路细节（PatchError message / audit error message 等），便于诊断。 */
      detail?: string;
    };

export interface AuditLoopOptions {
  currentSkill: Skill;
  delta: Delta;
  task: TaskContext;
  trials: TrialResult[];
  llm: LlmClient;
  config: Config;
  /** 调试钩子：把 patcher 的每次 LLM 输出落盘 / 记录。 */
  onPatchAttempt?: (info: skillPatcher.PatchAttemptInfo) => void;
}

export async function runAuditLoop(opts: AuditLoopOptions): Promise<AuditLoopOutcome> {
  const max = opts.config.iteration.max_audit_retries;
  let candidate: Skill = opts.currentSkill;
  let attemptDelta: Delta = opts.delta;
  let prevViolations: Violation[] = [];
  let prevCriticalSet: Set<string> | null = null;
  /** 历史曾出现过的 critical 集合并集——用于穿越 rate-limit 抖动判定收敛。 */
  const historicalCriticalUnion: Set<string> = new Set();
  let lastResult: AuditResult | null = null;

  for (let attempt = 0; attempt <= max; attempt++) {
    // patch
    let patched: Skill;
    try {
      const args: skillPatcher.PatchOptions = {
        currentSkill: opts.currentSkill,
        delta: attemptDelta,
        task: opts.task,
        llm: opts.llm,
      };
      if (attempt > 0) {
        args.previousSkill = candidate;
        args.previousViolations = prevViolations;
      }
      if (opts.onPatchAttempt !== undefined) {
        args.onAttempt = opts.onPatchAttempt;
      }
      patched = await skillPatcher.patch(args);
    } catch (err) {
      if (err instanceof PatchError) {
        return {
          kind: 'short_circuit',
          reason: 'patcher_unparseable',
          lastSkill: candidate === opts.currentSkill ? null : candidate,
          lastViolations: err.violations ?? prevViolations,
          attempts: attempt + 1,
          detail: err.message,
        };
      }
      throw err;
    }
    candidate = patched;

    // audit
    let result: AuditResult;
    try {
      result = await auditor.audit({
        candidate,
        task: opts.task,
        trials: opts.trials,
        llm: opts.llm,
        config: opts.config,
      });
    } catch (err) {
      if (attempt < max) continue;
      const msg = err instanceof Error ? err.message : String(err);
      // 即便整个 audit throw 也至少给出 1 条 info violation，避免下游空报。
      const fallbackViolations: Violation[] =
        prevViolations.length > 0
          ? prevViolations
          : [
              {
                checkId: 'audit-loop-error',
                checkName: 'AuditLoopError',
                severity: 'info',
                detail: `audit threw: ${msg}`,
                fixHint: 'transient or infra issue; re-run later.',
              },
            ];
      return {
        kind: 'short_circuit',
        reason: 'audit_error',
        lastSkill: candidate,
        lastViolations: fallbackViolations,
        attempts: attempt + 1,
        detail: msg,
      };
    }
    lastResult = result;

    if (result.passed) {
      return {
        kind: 'accepted',
        skill: candidate,
        auditResult: result,
        attempts: attempt + 1,
      };
    }

    const criticalSet = criticalKey(result.violations);
    for (const k of criticalSet) historicalCriticalUnion.add(k);
    const transientErrorPresent = result.violations.some(isTransientAuditError);

    // 收敛检查：critical 集合不变 → 短路。但若本轮存在 transient audit error
    // (rate-limit / 网络 5xx)，跳过当前比较，避免 critical 集合因 info 抖动假"有进展"。
    if (
      !transientErrorPresent &&
      prevCriticalSet !== null &&
      setEq(prevCriticalSet, criticalSet)
    ) {
      return {
        kind: 'short_circuit',
        reason: 'audit_no_progress',
        lastSkill: candidate,
        lastViolations: result.violations,
        attempts: attempt + 1,
        detail: `critical violations unchanged: ${[...criticalSet].join(', ')}`,
      };
    }
    // 备用收敛：当 critical ⊆ 历史并集 且 新增=0（即只是同一组在抖动），
    // 也判 no_progress——这能穿透 rate-limit 抖动。
    if (
      prevCriticalSet !== null &&
      criticalSet.size > 0 &&
      [...criticalSet].every((k) => historicalCriticalUnion.has(k)) &&
      [...criticalSet].every((k) => (prevCriticalSet as Set<string>).has(k))
    ) {
      return {
        kind: 'short_circuit',
        reason: 'audit_no_progress',
        lastSkill: candidate,
        lastViolations: result.violations,
        attempts: attempt + 1,
        detail: `critical violations stagnant within historical set: ${[...criticalSet].join(', ')}`,
      };
    }
    prevCriticalSet = criticalSet;
    prevViolations = result.violations;
    attemptDelta = violationsToDelta(result.violations);
  }

  return {
    kind: 'short_circuit',
    reason: 'audit_exhausted',
    lastSkill: candidate,
    lastViolations: lastResult?.violations ?? prevViolations,
    attempts: max + 1,
    detail: `exhausted ${max + 1} retries`,
  };
}

function criticalKey(violations: Violation[]): Set<string> {
  const set = new Set<string>();
  for (const v of violations) {
    if (v.severity === 'critical') set.add(`${String(v.checkId)}:${v.checkName}`);
  }
  return set;
}

/** 识别 transient audit error（rate-limit / 5xx / 网络）以避免误判 progress。 */
function isTransientAuditError(v: Violation): boolean {
  if (v.severity !== 'info') return false;
  const d = v.detail ?? '';
  return (
    /audit error:/i.test(d) ||
    /rate.?limit/i.test(d) ||
    /\b429\b/.test(d) ||
    /\b5\d{2}\b/.test(d) ||
    /timeout|ECONN|ENOTFOUND|EAI_AGAIN/i.test(d)
  );
}

function setEq(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}
