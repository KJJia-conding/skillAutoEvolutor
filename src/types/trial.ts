/**
 * Strategy / Trace / TrialResult — 论文 §3.2.1（多样化策略 + trial 反馈）相关类型。
 *
 * 参考 music-skills-eval_new/automation/types.py。
 */
import { z } from 'zod';

/** 单条策略：四个轴差异化（approach / toolPreference / abstractionLevel / focusArea）。 */
export const StrategySchema = z.object({
  id: z.string().min(1),
  approach: z.string(),
  toolPreference: z.string(),
  abstractionLevel: z.string(),
  focusArea: z.string(),
});
export type Strategy = z.infer<typeof StrategySchema>;

/** 子 Agent 的一次工具调用记录。 */
export const ToolCallSchema = z.object({
  tool: z.string(),
  input: z.string(),
  output: z.string(),
  timestamp: z.number(),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

/**
 * 单条策略试验的执行轨迹。`metadata` 可选，承载 reward 分解 / 权重 /
 * 阈值 / 降级标记等辅助信号；下游 trace_analyzer / auditor 不应依赖 metadata。
 */
export const TraceSchema = z.object({
  strategyId: z.string(),
  toolCalls: z.array(ToolCallSchema).default([]),
  intermediateResults: z.array(z.string()).default([]),
  finalOutput: z.string().default(''),
  tokensUsed: z.number().nonnegative().default(0),
  turns: z.number().nonnegative().default(0),
  wallClockSeconds: z.number().nonnegative().default(0),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type Trace = z.infer<typeof TraceSchema>;

/** 一条策略 trial 的最终结果（含 reward / passed 标记）。 */
export const TrialResultSchema = z.object({
  strategyId: z.string(),
  trace: TraceSchema,
  reward: z.number(),
  passed: z.boolean(),
  tokensUsed: z.number().nonnegative(),
  turns: z.number().nonnegative(),
  wallClockSeconds: z.number().nonnegative(),
});
export type TrialResult = z.infer<typeof TrialResultSchema>;
