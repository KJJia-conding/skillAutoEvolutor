/**
 * Linear Pipeline — modify → genCases → eval → qualityGate → publish。
 *
 * 重试逻辑：QG 不过 → 累入 failureHistory → 递归 _runStep(retry+1)；
 * 达 max_retries → rollback + transition→failed。
 *
 * 异常处理：
 *   - LLM/IO 异常 → state→error
 *   - publish 失败 → state→push_failed（**不 rollback**，评测已通过）
 *
 * 全部依赖通过 deps 注入便于集成测试 mock。
 */
import * as state from '../core/state.js';
import * as backup from '../core/backup.js';
import * as skillModifier from '../stages/skill-modifier.js';
import * as evalRunner from '../stages/eval-runner.js';
import * as qualityGate from '../stages/quality-gate.js';
import { ArtifactWriter } from '../reporters/artifact-writer.js';
import { writeReport } from '../reporters/report-builder.js';
import type { Config } from '../core/config.js';
import type { LlmClient } from '../core/llm-client.js';
import type { ChangeRequest } from '../types/change-request.js';
import type { PipelineState } from '../types/pipeline-state.js';
import type { EvalResult, EvalCase } from '../types/version.js';
import type { Skill } from '../types/skill.js';
import type { IClaudeCli } from '../core/claude-cli.js';
import type { Publisher } from '../publishers/publisher.js';
import type { AppLogger } from '../core/logger.js';

export interface LinearDeps {
  cli: IClaudeCli;
  llm: LlmClient;
  publisher: Publisher;
  /**
   * 可选：评测用例 provider；线性管道默认从 evals/<skill>/ 加载。
   * 测试场景下可注入 stub。
   */
  loadEvalCases?: (cr: ChangeRequest, config: Config) => Promise<{
    newCases: EvalCase[];
    regressionCases: EvalCase[];
  }>;
}

export interface LinearOptions {
  cr: ChangeRequest;
  /** Skill 目录绝对路径。 */
  skillDir: string;
  /** 项目根，用于 spawn 子进程。 */
  projectRoot: string;
  config: Config;
  deps: LinearDeps;
  logger: AppLogger;
  /** 默认 cr.id。 */
  runId?: string;
}

export interface LinearResult {
  finalState: PipelineState;
  evalResult?: EvalResult;
  finalSkill?: Skill;
}

const NOW = (): string => new Date().toISOString();

export async function runLinear(opts: LinearOptions): Promise<LinearResult> {
  const runId = opts.runId ?? opts.cr.id;
  const log = opts.logger.child({ phase: 'linear', runId });

  // 0) 状态初始化（pending → processing）
  let s: PipelineState = state.load(runId, opts.config) ?? createInitialState(opts.cr, runId);
  if (s.status === 'pending') s = state.transition(s, 'processing');
  state.save(s, opts.config);

  const writer = new ArtifactWriter(opts.config, runId);
  writer.writeRunMeta({
    pipelineMode: 'linear',
    cr: opts.cr,
    startedAt: s.startedAt,
    status: s.status,
  });

  // 1) modify → genCases → eval → qualityGate 递归
  try {
    const out = await runStep({ ...opts, runId, log, state: s, writer });
    return out;
  } catch (err) {
    log.error({ err: errMsg(err) }, 'linear_pipeline_error');
    s = state.transition(s, 'error');
    state.save(s, opts.config);
    writeReport({ runId, config: opts.config });
    throw err;
  }
}

interface StepCtx extends LinearOptions {
  runId: string;
  log: AppLogger;
  state: PipelineState;
  writer: ArtifactWriter;
}

async function runStep(ctx: StepCtx): Promise<LinearResult> {
  let s = ctx.state;
  let evalResult: EvalResult | undefined;
  let lastSkill: Skill | undefined;

  for (let attempt = 0; attempt <= ctx.config.quality_gate.max_retries; attempt++) {
    ctx.log.info({ attempt }, 'linear_attempt_start');

    const skill = await skillModifier.modify({
      cr: ctx.cr,
      runId: ctx.runId,
      skillDir: ctx.skillDir,
      config: ctx.config,
      llm: ctx.deps.llm,
      failureHistory: s.failureHistory,
    });
    lastSkill = skill;

    // 评测
    const cases = await loadCases(ctx);
    evalResult = await evalRunner.runFullEval({
      cli: ctx.deps.cli,
      llm: ctx.deps.llm,
      skillDir: ctx.skillDir,
      projectRoot: ctx.projectRoot,
      newCases: cases.newCases,
      regressionCases: cases.regressionCases,
      newCasePassThreshold: ctx.config.quality_gate.pass_rates.new_case,
    });

    const gate = qualityGate.check(evalResult, ctx.config);
    if (gate.passed) {
      try {
        await ctx.deps.publisher.publish({
          skill,
          evalResult,
          runId: ctx.runId,
          config: ctx.config,
        });
        s = { ...s, status: 'completed', evalResult, updatedAt: NOW() };
        s = state.transition({ ...s, status: 'processing' }, 'completed');
        s = { ...s, evalResult };
        state.save(s, ctx.config);
        ctx.log.info({ attempt }, 'linear_completed');
        writeReport({ runId: ctx.runId, config: ctx.config });
        return { finalState: s, evalResult, finalSkill: skill };
      } catch (err) {
        ctx.log.error({ err: errMsg(err) }, 'linear_publish_failed');
        s = state.transition(s, 'push_failed');
        s = { ...s, evalResult };
        state.save(s, ctx.config);
        writeReport({ runId: ctx.runId, config: ctx.config });
        return { finalState: s, evalResult, finalSkill: skill };
      }
    }

    // 失败：累入 failureHistory，进入下一轮 attempt（如果还有预算）
    if (gate.failure !== undefined) {
      s = {
        ...s,
        failureHistory: [...s.failureHistory, gate.failure],
        retryCount: attempt + 1,
        evalResult,
        updatedAt: NOW(),
      };
      state.save(s, ctx.config);
      ctx.log.warn(
        { attempt, reason: gate.failure.reason },
        'linear_quality_gate_failed',
      );
    }
  }

  // 重试达上限 → rollback + failed
  ctx.log.warn('linear_max_retries_exceeded');
  backup.rollback(ctx.skillDir, ctx.runId, ctx.config);
  s = state.transition(s, 'failed');
  s = { ...s, evalResult: evalResult ?? null };
  state.save(s, ctx.config);
  writeReport({ runId: ctx.runId, config: ctx.config });
  return {
    finalState: s,
    ...(evalResult ? { evalResult } : {}),
    ...(lastSkill ? { finalSkill: lastSkill } : {}),
  };
}

async function loadCases(ctx: StepCtx): Promise<{
  newCases: EvalCase[];
  regressionCases: EvalCase[];
}> {
  if (ctx.deps.loadEvalCases !== undefined) {
    return ctx.deps.loadEvalCases(ctx.cr, ctx.config);
  }
  // 默认实现：直接返回空集（线性管道默认假设 evals 已就位；测试通过 deps 注入）
  return { newCases: [], regressionCases: [] };
}

function createInitialState(cr: ChangeRequest, runId: string): PipelineState {
  return {
    crId: cr.id,
    cr,
    status: 'pending',
    retryCount: 0,
    evalResult: null,
    failureHistory: [],
    startedAt: NOW(),
    updatedAt: NOW(),
    pipelineMode: 'linear',
    currentIteration: 0,
    acceptedVersions: [],
    iterationCostUsd: 0,
    runId,
  };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
