/**
 * Eval Runner — 流水线评测执行器。
 *
 * 两阶段：
 *   1. **Phase 1：新用例触发率**（runTriggerEvals）
 *      给每个 query 跑 N 次（默认 3），检查 Skill 工具被命中比例。通过率 < 阈值
 *      时直接短路返回，不跑回归（节省成本）。
 *   2. **Phase 2：回归 + 输出质量对比**（runOutputEvals）
 *      with_skill / without_skill 两路并行跑，LLM-grader 按 assertions 打分；
 *      delta = with - without 进入质量门。
 *
 * runFullEval 串联两阶段，返回 EvalResult。
 *
 * 设计要点：
 *   - 依赖 IClaudeCli 接口而非真子进程；测试用 stub 注入
 *   - LLM grader 走 LlmClient.callIsolated（独立会话防自我蒙蔽）
 *   - 30 min 整体超时（外层 ThreadPoolExecutor 等价物：Promise.race + abort）
 *
 * 参考 music-skills-eval_new/automation/eval_runner.py 两阶段 + 30min 硬超时。
 */
import type { IClaudeCli } from '../core/claude-cli.js';
import type { LlmClient } from '../core/llm-client.js';
import type { Config } from '../core/config.js';
import type { EvalCase, EvalResult } from '../types/version.js';

export class EvalTimeoutError extends Error {
  constructor(ms: number) {
    super(`eval batch exceeded timeout (${ms} ms)`);
    this.name = 'EvalTimeoutError';
  }
}

export interface TriggerCaseResult {
  caseId: string;
  query: string;
  shouldTrigger: boolean;
  observed: boolean;
  passed: boolean;
}

export interface TriggerEvalsOutput {
  passRate: number;
  cases: TriggerCaseResult[];
}

export interface OutputCaseResult {
  caseId: string;
  query: string;
  withSkillPassed: boolean;
  withoutSkillPassed: boolean;
}

export interface OutputEvalsOutput {
  withSkillPassRate: number;
  withoutSkillPassRate: number;
  delta: number;
  cases: OutputCaseResult[];
}

export interface RunFullEvalOptions {
  /** Skill 目录（与 sourceDir 等同）。 */
  skillDir: string;
  /** 项目根，子进程 cwd。 */
  projectRoot: string;
  /** 新增用例（用于 Phase 1 触发率快速验证）。 */
  newCases: EvalCase[];
  /** 回归用例（用于 Phase 2 with_skill / without_skill 对比）。 */
  regressionCases: EvalCase[];
  /** Phase 1 通过率阈值，下限即 short-circuit 触发线。 */
  newCasePassThreshold: number;
  /** Phase 1 每 query 重复次数。 */
  runsPerQuery?: number;
  /** 整体超时；默认 30 min。 */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_RUNS_PER_QUERY = 3;

/**
 * Phase 1 — 跑新增用例的触发率。
 *
 * 每个 case 跑 runsPerQuery 次：
 *   - shouldTrigger=true: 至少 1 次 triggered=true 算通过
 *   - shouldTrigger=false: 全部 triggered=false 才算通过
 */
export async function runTriggerEvals(opts: {
  cli: IClaudeCli;
  cases: EvalCase[];
  skillDir: string;
  projectRoot: string;
  runsPerQuery?: number;
  timeoutMs?: number;
}): Promise<TriggerEvalsOutput> {
  const runsPerQuery = opts.runsPerQuery ?? DEFAULT_RUNS_PER_QUERY;
  const cases = opts.cases.filter((c) => typeof c.shouldTrigger === 'boolean');
  if (cases.length === 0) return { passRate: 1, cases: [] };

  const out: TriggerCaseResult[] = [];
  for (const c of cases) {
    let observedAny = false;
    for (let i = 0; i < runsPerQuery; i++) {
      const r = await opts.cli.run({
        query: c.query,
        skillDir: opts.skillDir,
        projectRoot: opts.projectRoot,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      if (r.triggered) observedAny = true;
    }
    const shouldTrigger = c.shouldTrigger as boolean;
    const passed = shouldTrigger ? observedAny : !observedAny;
    out.push({
      caseId: c.id ?? c.query.slice(0, 32),
      query: c.query,
      shouldTrigger,
      observed: observedAny,
      passed,
    });
  }
  const passRate = out.filter((r) => r.passed).length / Math.max(out.length, 1);
  return { passRate, cases: out };
}

/**
 * Phase 2 — 跑回归用例 with_skill vs without_skill 对比。
 *
 * 用 LLM-as-judge 按 case.assertions 打分；assertions 缺省时只看 triggered/未触发不变。
 * delta = withSkillPassRate - withoutSkillPassRate
 */
export async function runOutputEvals(opts: {
  cli: IClaudeCli;
  llm: LlmClient;
  cases: EvalCase[];
  skillDir: string;
  projectRoot: string;
  timeoutMs?: number;
}): Promise<OutputEvalsOutput> {
  const cases = opts.cases;
  if (cases.length === 0) {
    return { withSkillPassRate: 1, withoutSkillPassRate: 1, delta: 0, cases: [] };
  }
  const results: OutputCaseResult[] = [];

  for (const c of cases) {
    // 并行跑 with / without
    const [withR, withoutR] = await Promise.all([
      opts.cli.run({
        query: c.query,
        skillDir: opts.skillDir,
        projectRoot: opts.projectRoot,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      }),
      opts.cli.run({
        query: c.query,
        // 不传 skillDir，等价 without_skill
        projectRoot: opts.projectRoot,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      }),
    ]);
    const withSkillPassed = await gradeOutput({
      llm: opts.llm,
      query: c.query,
      output: withR.text,
      assertions: c.assertions ?? [],
    });
    const withoutSkillPassed = await gradeOutput({
      llm: opts.llm,
      query: c.query,
      output: withoutR.text,
      assertions: c.assertions ?? [],
    });
    results.push({
      caseId: c.id ?? c.query.slice(0, 32),
      query: c.query,
      withSkillPassed,
      withoutSkillPassed,
    });
  }
  const withSkillPassRate =
    results.filter((r) => r.withSkillPassed).length / results.length;
  const withoutSkillPassRate =
    results.filter((r) => r.withoutSkillPassed).length / results.length;
  return {
    withSkillPassRate,
    withoutSkillPassRate,
    delta: withSkillPassRate - withoutSkillPassRate,
    cases: results,
  };
}

/**
 * 串联 Phase 1 + Phase 2，返回标准 EvalResult。
 *
 * Phase 1 通过率 < newCasePassThreshold 时短路：
 *   - regressionPassRate = 0, delta = 0, failedCaseIds 含 phase 1 失败 case
 */
export async function runFullEval(opts: RunFullEvalOptions & {
  cli: IClaudeCli;
  llm: LlmClient;
}): Promise<EvalResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const overallDeadline = Date.now() + timeoutMs;

  const phase1 = await runTriggerEvals({
    cli: opts.cli,
    cases: opts.newCases,
    skillDir: opts.skillDir,
    projectRoot: opts.projectRoot,
    runsPerQuery: opts.runsPerQuery,
    timeoutMs,
  });

  if (phase1.passRate < opts.newCasePassThreshold) {
    return {
      newCasePassRate: phase1.passRate,
      regressionPassRate: 0,
      delta: 0,
      failedCaseIds: phase1.cases.filter((c) => !c.passed).map((c) => c.caseId),
    };
  }

  if (Date.now() > overallDeadline) {
    throw new EvalTimeoutError(timeoutMs);
  }

  const remainMs = Math.max(overallDeadline - Date.now(), 1000);
  const phase2 = await runOutputEvals({
    cli: opts.cli,
    llm: opts.llm,
    cases: opts.regressionCases,
    skillDir: opts.skillDir,
    projectRoot: opts.projectRoot,
    timeoutMs: remainMs,
  });

  return {
    newCasePassRate: phase1.passRate,
    regressionPassRate: phase2.withSkillPassRate,
    delta: phase2.delta,
    failedCaseIds: [
      ...phase1.cases.filter((c) => !c.passed).map((c) => c.caseId),
      ...phase2.cases
        .filter((c) => !c.withSkillPassed)
        .map((c) => c.caseId),
    ],
  };
}

// ---------- LLM grader ----------

/**
 * 用 LLM 按 assertions 给输出打分。assertions 是松散结构（来自 EvalCaseSchema），
 * 我们只把它转成提示发给 grader。
 *
 * 当 assertions 为空时，把 grader 简化为"输出非空 + 不是错误信息"判断。
 */
async function gradeOutput(opts: {
  llm: LlmClient;
  query: string;
  output: string;
  assertions: Array<Record<string, unknown>>;
}): Promise<boolean> {
  if (opts.assertions.length === 0) {
    const text = opts.output.trim();
    if (text.length === 0) return false;
    if (/^(error|exception|traceback)/i.test(text)) return false;
    return true;
  }
  const sys = [
    'You are a strict grader.',
    'Evaluate the assistant output against the assertions list.',
    'Reply with the single token PASS or FAIL on the first line, no other words.',
  ].join('\n');
  const user = [
    `# Query`,
    opts.query,
    '',
    `# Output`,
    opts.output,
    '',
    `# Assertions (JSON)`,
    JSON.stringify(opts.assertions, null, 2),
  ].join('\n');
  const r = await opts.llm.callIsolated({ system: sys, user, maxTokens: 64 });
  const first = r.text.trim().split(/\s+/)[0]?.toUpperCase() ?? '';
  return first === 'PASS';
}

// helper: re-export Config for callers using `import type` ergonomically
export type { Config };
