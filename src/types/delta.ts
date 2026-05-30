/**
 * Delta — 对比抽取的"补丁意图"。
 *
 * trace_analyzer 把成功/失败 trace 集合喂给 LLM，让 LLM 输出
 * 当前 skill 的"缺指引 / 误指引 / 未覆盖模式 / 可复用代码"四类增量信号；
 * skill_patcher 据此做最小定向修补。
 *
 * 论文 §3.2.2 公式 (2)。
 */
import { z } from 'zod';

export const DeltaSchema = z.object({
  /** skill 中缺失的、能让 trial 成功的指引。 */
  missingGuidance: z.array(z.string()).default([]),
  /** skill 中存在但实际误导 Agent 的指引。 */
  misleadingGuidance: z.array(z.string()).default([]),
  /** trial 中暴露但 skill 未覆盖的输入/任务模式。 */
  uncoveredPatterns: z.array(z.string()).default([]),
  /** 多次 trial 中复用的代码片段，可能值得抽到 scripts/。 */
  reusableCode: z.array(z.string()).default([]),
  /** 产生本 Delta 的 trace id（用于追溯）。 */
  sourceTraceIds: z.array(z.string()).default([]),
});
export type Delta = z.infer<typeof DeltaSchema>;
