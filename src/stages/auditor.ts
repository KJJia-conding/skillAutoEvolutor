/**
 * Auditor — 9 项独立审计（论文 §3.2.3）。
 *
 * 流程：
 *   - 按 config 取启用的 check 列表（8/9 部署相关，可关）
 *   - 每项独立 callIsolated（论文核心：干净上下文 / isolated_model）
 *   - LLM 返回 {passed, detail, fixHint}；解析失败该项 → severity=info violation
 *   - 单项 throw → 该项标记 error 但不阻塞其他项
 *   - 汇总：critical 任一不过 → AuditResult.passed = false
 *
 * 参考 music-skills-eval_new/automation/auditor.py。
 */
import type { LlmClient } from '../core/llm-client.js';
import type { Config } from '../core/config.js';
import type { TaskContext, Skill } from '../types/skill.js';
import type { TrialResult } from '../types/trial.js';
import type { AuditResult, Violation } from '../types/audit.js';
import { listEnabledChecks, type AuditCheckSpec } from './audit-checks.js';

export interface AuditOptions {
  candidate: Skill;
  task: TaskContext;
  trials: TrialResult[];
  llm: LlmClient;
  config: Config;
}

export async function audit(opts: AuditOptions): Promise<AuditResult> {
  const checks = listEnabledChecks({
    enableCheck8: opts.config.iteration.audit_checks.enable_check_8,
    enableCheck9: opts.config.iteration.audit_checks.enable_check_9,
  });

  // 并行跑所有 check
  const results = await Promise.all(
    checks.map(async (c) => {
      try {
        return await runOneCheck(c, opts);
      } catch (err) {
        return makeErrorViolation(c, err);
      }
    }),
  );

  const violations: Violation[] = results.filter((v): v is Violation => v !== null);
  const criticalFailed = violations.some((v) => v.severity === 'critical');
  return { passed: !criticalFailed, violations };
}

// ---------- internals ----------

interface CheckLlmReply {
  passed: boolean;
  detail?: string;
  fixHint?: string;
}

async function runOneCheck(
  c: AuditCheckSpec,
  opts: AuditOptions,
): Promise<Violation | null> {
  const r = await opts.llm.callIsolated({
    system: c.buildSystem(),
    user: c.buildUser({
      candidate: opts.candidate,
      task: opts.task,
      trials: opts.trials,
    }),
    maxTokens: 1536,
  });
  const reply = parseCheckReply(r.text);
  if (reply.passed) return null;
  return {
    checkId: c.id,
    checkName: c.name,
    severity: c.critical ? 'critical' : 'warning',
    detail: reply.detail ?? '(no detail provided)',
    fixHint: reply.fixHint ?? '(no fix hint)',
  };
}

function parseCheckReply(text: string): CheckLlmReply {
  const candidates = [text.trim()];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence && typeof fence[1] === 'string') candidates.push(fence[1].trim());
  const lb = text.indexOf('{');
  const rb = text.lastIndexOf('}');
  if (lb !== -1 && rb > lb) candidates.push(text.slice(lb, rb + 1));

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (parsed === null || typeof parsed !== 'object') continue;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.passed === 'boolean') {
        return {
          passed: obj.passed,
          detail: typeof obj.detail === 'string' ? obj.detail : undefined,
          fixHint: typeof obj.fixHint === 'string' ? obj.fixHint : undefined,
        };
      }
    } catch {
      continue;
    }
  }
  // 解析失败 → 视为不通过（保守）但 severity=info（不阻断）
  return {
    passed: false,
    detail: `unparseable audit reply: ${text.slice(0, 120)}`,
    fixHint: 'rerun audit; LLM did not return valid JSON',
  };
}

function makeErrorViolation(c: AuditCheckSpec, err: unknown): Violation {
  return {
    checkId: c.id,
    checkName: c.name,
    severity: 'info',
    detail: `audit error: ${err instanceof Error ? err.message : String(err)}`,
    fixHint: 'transient; will be re-evaluated next round',
  };
}
