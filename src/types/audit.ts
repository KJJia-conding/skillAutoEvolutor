/**
 * Audit — 论文 §3.2.3 9 项独立审计的违规与汇总结果。
 *
 * checkId 用 union(number | string)：1-9 是数字；"2b" 是 ScriptBloat
 * 的 sub-check。critical 项任一失败 → audit.passed=false。
 */
import { z } from 'zod';

export const ViolationSeveritySchema = z.enum(['critical', 'warning', 'info']);
export type ViolationSeverity = z.infer<typeof ViolationSeveritySchema>;

export const ViolationSchema = z.object({
  /** 数字 1-9 或 "2b" 等 sub-check 字符串 id。 */
  checkId: z.union([z.number().int(), z.string()]),
  checkName: z.string(),
  severity: ViolationSeveritySchema,
  detail: z.string(),
  fixHint: z.string(),
});
export type Violation = z.infer<typeof ViolationSchema>;

export const AuditResultSchema = z.object({
  passed: z.boolean(),
  violations: z.array(ViolationSchema).default([]),
});
export type AuditResult = z.infer<typeof AuditResultSchema>;
