/**
 * ChangeRequest 协议（与外部业务 API 协议保持下划线 snake_case，
 * 内部 TS 代码用 camelCase 字段名）。
 *
 * 参考 music-skills-eval_new/automation/models.py 的 ChangeRequest / CRStatus / ChangeType。
 */
import { z } from 'zod';

/** 流水线状态枚举。终态：completed / failed / error / push_failed。 */
export const CRStatusSchema = z.enum([
  'pending',
  'processing',
  'iterating',
  'completed',
  'failed',
  'error',
  'push_failed',
]);
export type CRStatus = z.infer<typeof CRStatusSchema>;

/** 变更类型；线性 vs 迭代管道路由依据。 */
export const ChangeTypeSchema = z.enum([
  'fix_output',
  'adjust_trigger',
  'enhance_rule',
  'add_rule',
]);
export type ChangeType = z.infer<typeof ChangeTypeSchema>;

/** 外部业务投递的变更请求。字段贴近参考项目，下划线命名以兼容 HTTP 协议。 */
export const ChangeRequestSchema = z.object({
  id: z.string().min(1),
  skill: z.string().min(1),
  intent: z.string().min(1),
  change_type: ChangeTypeSchema,
  target_files: z.array(z.string()).default([]),
  sample_inputs: z.array(z.string()).default([]),
});
export type ChangeRequest = z.infer<typeof ChangeRequestSchema>;
