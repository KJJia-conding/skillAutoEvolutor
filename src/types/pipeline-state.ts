/**
 * PipelineState — 单条 ChangeRequest 的流水线持久化状态。
 *
 * 由 src/core/state.ts 原子持久化（tmp + rename），按 cr_id 一文件。
 * 字段尽量贴近参考项目 PipelineState；新增 pipelineMode / iteration
 * 相关字段供迭代管道使用。
 */
import { z } from 'zod';
import { ChangeRequestSchema, CRStatusSchema } from './change-request.js';
import { EvalResultSchema, FailureDetailSchema } from './version.js';

export const PipelineModeSchema = z.enum(['linear', 'iterative', 'bootstrap']);
export type PipelineMode = z.infer<typeof PipelineModeSchema>;

export const PipelineStateSchema = z.object({
  crId: z.string().min(1),
  cr: ChangeRequestSchema,
  status: CRStatusSchema,
  retryCount: z.number().int().nonnegative().default(0),
  evalResult: EvalResultSchema.nullable().default(null),
  failureHistory: z.array(FailureDetailSchema).default([]),
  startedAt: z.string(),
  updatedAt: z.string(),

  // ---- 迭代管道专属字段 ----
  pipelineMode: PipelineModeSchema.default('linear'),
  currentIteration: z.number().int().nonnegative().default(0),
  /** 已通过 audit 的 versionRecord id 列表（产物文件路径或 hash）。 */
  acceptedVersions: z.array(z.string()).default([]),
  iterationCostUsd: z.number().nonnegative().default(0),

  /** runId 与 crId 通常一致；bootstrap 模式无 cr 时单独生成。 */
  runId: z.string().min(1),
});
export type PipelineState = z.infer<typeof PipelineStateSchema>;
