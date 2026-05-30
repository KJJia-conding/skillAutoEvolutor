/**
 * VersionRecord / EvalResult / FailureDetail — 单轮迭代/线性管道的产物记录。
 *
 * 参考 music-skills-eval_new/automation/types.py 的 VersionRecord
 * + automation/models.py 的 EvalResult / FailureDetail。
 */
import { z } from 'zod';
import { SkillSchema } from './skill.js';
import { TrialResultSchema } from './trial.js';
import { AuditResultSchema } from './audit.js';
import { DeltaSchema } from './delta.js';

/** 单条评测用例（trigger 或 output）。schema 故意宽松，以兼容多种来源。 */
export const EvalCaseSchema = z.object({
  id: z.string().optional(),
  query: z.string(),
  /** 触发率用例必填：是否预期触发当前 skill。 */
  shouldTrigger: z.boolean().optional(),
  /** output 用例的断言列表（contains_section / contains_text / not_contains_text 等）。 */
  assertions: z.array(z.record(z.string(), z.unknown())).optional(),
  /** 黄金答案文件路径，可选。 */
  goldenFile: z.string().optional(),
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

/**
 * 流水线评测产物：新用例通过率 + 回归通过率 + 增量 delta。
 * 用于量化质量门判定。
 */
export const EvalResultSchema = z.object({
  newCasePassRate: z.number().min(0).max(1),
  regressionPassRate: z.number().min(0).max(1),
  delta: z.number(),
  /** 失败用例 id 列表（用于失败历史回灌 prompt）。 */
  failedCaseIds: z.array(z.string()).default([]),
});
export type EvalResult = z.infer<typeof EvalResultSchema>;

/** 单次质量门失败的详情；累入 failureHistory 供下次重试 prompt 使用。 */
export const FailureDetailSchema = z.object({
  reason: z.string(),
  failedCaseIds: z.array(z.string()).default([]),
  expectedVsActual: z.array(
    z.object({
      caseId: z.string(),
      expected: z.string(),
      actual: z.string(),
    }),
  ).default([]),
  attemptedAt: z.string(),
});
export type FailureDetail = z.infer<typeof FailureDetailSchema>;

/**
 * 单轮迭代被 audit 接受后的版本记录。
 * finalize 阶段读取 acceptedRecords 列表选最优 v*。
 */
export const VersionRecordSchema = z.object({
  iteration: z.number().int().nonnegative(),
  skillSnapshot: SkillSchema,
  trialResults: z.array(TrialResultSchema),
  auditResult: AuditResultSchema,
  delta: DeltaSchema,
  costUsd: z.number().nonnegative().default(0),
  tokensUsed: z.number().nonnegative().default(0),
  wallClockSeconds: z.number().nonnegative().default(0),
});
export type VersionRecord = z.infer<typeof VersionRecordSchema>;
