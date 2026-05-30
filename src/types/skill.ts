/**
 * Skill 制品与 TaskContext 类型。
 *
 * Skill 对应磁盘上一个 skill 目录（SKILL.md + scripts/ + references/）。
 * TaskContext 是流水线运行时的任务上下文，所有阶段模块共享。
 */
import { z } from 'zod';
import { ChangeTypeSchema } from './change-request.js';

/**
 * Skill 内存表示。`scripts` / `references` 用 path → content 映射，
 * 便于 patcher 做不可变更新（返回新 map 而非原地修改）。
 */
export const SkillSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  body: z.string(),
  scripts: z.record(z.string(), z.string()),
  references: z.record(z.string(), z.string()),
  /** 源目录绝对/相对路径；持久化时回写到此目录。 */
  sourceDir: z.string(),
});
export type Skill = z.infer<typeof SkillSchema>;

/**
 * 任务上下文。每条 CR 在路由后构造一份，传给所有阶段模块。
 *
 * train/test eval set 的具体 schema 在 version.ts 的 EvalCase 内定义；
 * 这里使用 z.unknown() 是为了避免循环依赖，同时允许 evals 文件结构演进。
 */
export const TaskContextSchema = z.object({
  skillName: z.string().min(1),
  skillDir: z.string(),
  changeType: ChangeTypeSchema,
  instruction: z.string(),
  evalDir: z.string(),
  trainEvalSet: z.unknown(),
  testEvalSet: z.unknown(),
});
export type TaskContext = z.infer<typeof TaskContextSchema>;
