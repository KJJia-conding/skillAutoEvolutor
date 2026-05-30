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
 *   - patcher_unparseable：patch 抛 PatchError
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
    };

export interface AuditLoopOptions {
  currentSkill: Skill;
  delta: Delta;
  task: TaskContext;
  trials: TrialResult[];
  llm: LlmClient;
  config: Config;
}

export async function runAuditLoop(opts: AuditLoopOptions): Promise<AuditLoopOutcome> {
  const max = opts.config.iteration.max_audit_retries;
  let candidate: Skill = opts.currentSkill;
  let attemptDelta: Delta = opts.delta;
  let prevViolations: Violation[] = [];
  let prevCriticalSet: Set<string> | null = null;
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
      patched = await skillPatcher.patch(args);
    } catch (err) {
      if (err instanceof PatchError) {
        return {
          kind: 'short_circuit',
          reason: 'patcher_unparseable',
          lastSkill: candidate === opts.currentSkill ? null : candidate,
          lastViolations: prevViolations,
          attempts: attempt + 1,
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
      return {
        kind: 'short_circuit',
        reason: 'audit_error',
        lastSkill: candidate,
        lastViolations: prevViolations,
        attempts: attempt + 1,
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

    // 收敛检查：critical 集合不变 → 短路
    const criticalSet = criticalKey(result.violations);
    if (prevCriticalSet !== null && setEq(prevCriticalSet, criticalSet)) {
      return {
        kind: 'short_circuit',
        reason: 'audit_no_progress',
        lastSkill: candidate,
        lastViolations: result.violations,
        attempts: attempt + 1,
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
  };
}

function criticalKey(violations: Violation[]): Set<string> {
  const set = new Set<string>();
  for (const v of violations) {
    if (v.severity === 'critical') set.add(`${String(v.checkId)}:${v.checkName}`);
  }
  return set;
}

function setEq(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}
