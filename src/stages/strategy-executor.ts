/**
 * Strategy Executor — 按策略并行 spawn 隔离子 Agent。
 *
 * 流程：
 *   - 对每条 Strategy：写一份临时 strategy 文件（描述四轴）
 *   - spawn `claude` CLI 子进程：传任务 query + 策略文件路径作为 user prompt
 *   - 流式收集 trace（tool_calls / tokens / turns / wall_clock_seconds）
 *   - 跑完用 evalRunner 等价的 grader 给 reward + passed
 *
 * 并行：Promise.allSettled，单条 trial 失败降级（reward=0 / passed=false / metadata.error）。
 *
 * 测试通过 IClaudeCli 接口注入 stub。
 *
 * 参考 music-skills-eval_new/automation/strategy_executor.py。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { IClaudeCli, ClaudeStreamEvent } from '../core/claude-cli.js';
import type { LlmClient } from '../core/llm-client.js';
import type { TaskContext } from '../types/skill.js';
import type { Skill } from '../types/skill.js';
import type { Strategy, Trace, TrialResult, ToolCall } from '../types/trial.js';

export interface RunWithStrategiesOptions {
  task: TaskContext;
  strategies: Strategy[];
  /** 当前 skill，传递给子 Agent 作为可调技能；R=0 时为 null。 */
  currentSkill: Skill | null;
  /**
   * 整轮总超时；每条 trial 的硬超时 = ceil(timeoutMs / K)。
   */
  timeoutMs: number;
  cli: IClaudeCli;
  llm: LlmClient;
  /** 子进程 cwd；通常即用户项目根。 */
  projectRoot: string;
  /** 评分函数：trace.finalOutput → reward(0..1) + passed。默认基于 finalOutput 非空启发式。 */
  grade?: (trace: Trace, strategy: Strategy) => Promise<{ reward: number; passed: boolean }>;
}

export async function runWithStrategies(
  opts: RunWithStrategiesOptions,
): Promise<TrialResult[]> {
  const perTrialTimeout = Math.max(
    Math.floor(opts.timeoutMs / Math.max(opts.strategies.length, 1)),
    5_000,
  );
  const grader = opts.grade ?? defaultGrade;

  const promises = opts.strategies.map((strategy) =>
    runSingle({
      strategy,
      task: opts.task,
      currentSkill: opts.currentSkill,
      timeoutMs: perTrialTimeout,
      cli: opts.cli,
      projectRoot: opts.projectRoot,
      grader,
    }),
  );
  const settled = await Promise.allSettled(promises);
  return settled.map((s, i) => {
    if (s.status === 'fulfilled') return s.value;
    return failedTrial(opts.strategies[i] as Strategy, String(s.reason ?? 'unknown'));
  });
}

interface SingleOpts {
  strategy: Strategy;
  task: TaskContext;
  currentSkill: Skill | null;
  timeoutMs: number;
  cli: IClaudeCli;
  projectRoot: string;
  grader: (trace: Trace, strategy: Strategy) => Promise<{ reward: number; passed: boolean }>;
}

async function runSingle(opts: SingleOpts): Promise<TrialResult> {
  const tmp = writeTempStrategy(opts.strategy);
  try {
    const query = buildQuery(opts.task, opts.strategy, tmp.relPath);
    const events: ClaudeStreamEvent[] = [];
    const r = await opts.cli.run({
      query,
      skillDir: opts.currentSkill?.sourceDir,
      projectRoot: opts.projectRoot,
      timeoutMs: opts.timeoutMs,
      onEvent: (ev) => events.push(ev),
    });

    const trace: Trace = {
      strategyId: opts.strategy.id,
      toolCalls: extractToolCalls(events),
      intermediateResults: [],
      finalOutput: r.text,
      tokensUsed: 0,
      turns: countTurns(events),
      wallClockSeconds: r.wallClockSeconds,
      metadata: {
        ...(r.timedOut ? { timedOut: true } : {}),
        ...(r.spawnError !== undefined ? { spawnError: r.spawnError } : {}),
        ...(r.stderr !== undefined ? { stderr: r.stderr } : {}),
        ...(r.exitCode !== null && r.exitCode !== 0
          ? { exitCode: r.exitCode }
          : {}),
      },
    };
    const grade = await opts.grader(trace, opts.strategy);
    return {
      strategyId: opts.strategy.id,
      trace,
      reward: grade.reward,
      passed: grade.passed,
      tokensUsed: trace.tokensUsed,
      turns: trace.turns,
      wallClockSeconds: trace.wallClockSeconds,
    };
  } finally {
    tmp.cleanup();
  }
}

function failedTrial(strategy: Strategy, errMsg: string): TrialResult {
  const trace: Trace = {
    strategyId: strategy.id,
    toolCalls: [],
    intermediateResults: [],
    finalOutput: '',
    tokensUsed: 0,
    turns: 0,
    wallClockSeconds: 0,
    metadata: { error: errMsg },
  };
  return {
    strategyId: strategy.id,
    trace,
    reward: 0,
    passed: false,
    tokensUsed: 0,
    turns: 0,
    wallClockSeconds: 0,
  };
}

// ---------- helpers ----------

function writeTempStrategy(s: Strategy): { absPath: string; relPath: string; cleanup: () => void } {
  const dir = path.join(os.tmpdir(), 'skill-evol-strategy');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `strategy-${s.id}-${randomUUID().slice(0, 8)}.md`);
  const body = [
    `# Strategy ${s.id}`,
    '',
    `- approach: ${s.approach}`,
    `- toolPreference: ${s.toolPreference}`,
    `- abstractionLevel: ${s.abstractionLevel}`,
    `- focusArea: ${s.focusArea}`,
  ].join('\n');
  fs.writeFileSync(file, body, 'utf-8');
  return {
    absPath: file,
    relPath: file,
    cleanup: () => {
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } catch {
        // 静默
      }
    },
  };
}

function buildQuery(task: TaskContext, s: Strategy, strategyPath: string): string {
  return [
    `Task: ${task.instruction}`,
    `Skill: ${task.skillName}`,
    `Strategy file: ${strategyPath}`,
    `Strategy id: ${s.id}`,
    `Approach: ${s.approach}`,
    `Tool preference: ${s.toolPreference}`,
    `Focus area: ${s.focusArea}`,
  ].join('\n');
}

function extractToolCalls(events: ClaudeStreamEvent[]): ToolCall[] {
  const out: ToolCall[] = [];
  for (const ev of events) {
    const candidates: ClaudeStreamEvent[] = [ev];
    const cb = ev.content_block;
    if (cb !== undefined && typeof cb === 'object' && cb !== null) {
      candidates.push(cb as ClaudeStreamEvent);
    }
    for (const c of candidates) {
      if (c.type !== 'tool_use') continue;
      const tool = typeof c.name === 'string' ? c.name : 'unknown';
      const inputStr = typeof c.input === 'string' ? c.input : JSON.stringify(c.input ?? {});
      out.push({
        tool,
        input: inputStr,
        output: '',
        timestamp: Date.now(),
      });
    }
  }
  return out;
}

function countTurns(events: ClaudeStreamEvent[]): number {
  let n = 0;
  for (const ev of events) {
    if (ev.type === 'message_start') n++;
  }
  return n;
}

async function defaultGrade(trace: Trace): Promise<{ reward: number; passed: boolean }> {
  const t = trace.finalOutput.trim();
  if (t.length === 0) return { reward: 0, passed: false };
  if (/^(error|exception|traceback)/i.test(t)) return { reward: 0, passed: false };
  // 简单线性奖励：长度归一化（0..1）+ 工具使用奖励
  const lenScore = Math.min(t.length / 1000, 1);
  const toolScore = Math.min(trace.toolCalls.length / 5, 1);
  const reward = 0.5 * lenScore + 0.5 * toolScore;
  return { reward, passed: reward >= 0.3 };
}
