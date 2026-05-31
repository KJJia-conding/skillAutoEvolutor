/**
 * Iterative Pipeline — 论文四阶段：理解 → R 轮迭代 → 终稿 → 验证。
 *
 * R 轮每轮：
 *   strategyGenerator → strategyExecutor → traceAnalyzer.contrast → auditLoop
 *   (patch + audit 内循环含 max_audit_retries) → 接受 / 短路
 *
 * finalize 阶段从 acceptedSkills 选 v*；进量化质量门；publish 或 failed。
 *
 * bootstrap 模式：currentSkill 为最小 placeholder，其余流程一致。
 */
import * as state from '../core/state.js';
import * as backup from '../core/backup.js';
import * as strategyGenerator from '../stages/strategy-generator.js';
import * as strategyExecutor from '../stages/strategy-executor.js';
import * as traceAnalyzer from '../stages/trace-analyzer.js';
import * as evalRunner from '../stages/eval-runner.js';
import * as qualityGate from '../stages/quality-gate.js';
import { finalize, NoAcceptedSkillError } from '../stages/finalize.js';
import { runAuditLoop, type AuditLoopOutcome } from './audit-loop.js';
import { ArtifactWriter } from '../reporters/artifact-writer.js';
import { writeReport } from '../reporters/report-builder.js';
import type { Config } from '../core/config.js';
import type { LlmClient } from '../core/llm-client.js';
import type { ChangeRequest } from '../types/change-request.js';
import type { PipelineState, PipelineMode } from '../types/pipeline-state.js';
import type {
  EvalResult,
  EvalCase,
  VersionRecord,
} from '../types/version.js';
import type { Skill, TaskContext } from '../types/skill.js';
import type { TrialResult } from '../types/trial.js';
import type { IClaudeCli } from '../core/claude-cli.js';
import type { Publisher } from '../publishers/publisher.js';
import type { AppLogger } from '../core/logger.js';

export interface IterativeDeps {
  cli: IClaudeCli;
  llm: LlmClient;
  publisher: Publisher;
  loadEvalCases?: (cr: ChangeRequest, config: Config) => Promise<{
    newCases: EvalCase[];
    regressionCases: EvalCase[];
  }>;
}

export interface IterativeOptions {
  cr: ChangeRequest;
  /**
   * 当前 skill。bootstrap 模式可传 placeholder。null 表示 R=0 引导（首次也允许）。
   */
  currentSkill: Skill | null;
  task: TaskContext;
  config: Config;
  deps: IterativeDeps;
  logger: AppLogger;
  mode: PipelineMode; // 'iterative' | 'bootstrap'
  runId?: string;
}

export interface IterativeResult {
  finalState: PipelineState;
  finalSkill?: Skill;
  evalResult?: EvalResult;
}

const NOW = (): string => new Date().toISOString();

export async function runIterative(opts: IterativeOptions): Promise<IterativeResult> {
  const runId = opts.runId ?? opts.cr.id;
  const log = opts.logger.child({ phase: opts.mode, runId });
  let s: PipelineState =
    state.load(runId, opts.config) ?? createInitialState(opts.cr, runId, opts.mode);
  if (s.status === 'pending') s = state.transition(s, 'processing');
  s = state.transition(s, 'iterating');
  state.save(s, opts.config);

  const writer = new ArtifactWriter(opts.config, runId);
  writer.writeRunMeta({
    pipelineMode: opts.mode,
    cr: opts.cr,
    startedAt: s.startedAt,
    status: s.status,
  });
  if (opts.currentSkill !== null) {
    writer.writeTop('00_initial_skill.json', opts.currentSkill);
  }
  writer.writeTop('00_task_context.json', opts.task);

  try {
    return await runRounds({ ...opts, runId, log, writer, state: s });
  } catch (err) {
    log.error({ err: errMsg(err) }, 'iterative_pipeline_error');
    s = state.transition(s, 'error');
    state.save(s, opts.config);
    writeReport({ runId, config: opts.config });
    throw err;
  }
}

interface RoundsCtx extends IterativeOptions {
  runId: string;
  log: AppLogger;
  writer: ArtifactWriter;
  state: PipelineState;
}

async function runRounds(ctx: RoundsCtx): Promise<IterativeResult> {
  let s = ctx.state;
  const R = ctx.config.iteration.rounds;
  const K = ctx.config.iteration.explore_width;
  const accepted: VersionRecord[] = [];
  let currentSkill: Skill | null = ctx.currentSkill;
  let prevTraces: { trace: TrialResult['trace']; passed: boolean }[] | undefined;

  for (let r = 0; r < R; r++) {
    ctx.log.info({ r, K }, 'iter_round_start');
    s = { ...s, currentIteration: r, updatedAt: NOW() };
    state.save(s, ctx.config);

    // 1) strategy
    const strategies = await strategyGenerator.generate({
      task: ctx.task,
      currentSkill,
      ...(prevTraces !== undefined ? { prevTraces } : {}),
      K,
      llm: ctx.deps.llm,
    });
    ctx.writer.writeIter(r, '01_strategies.json', strategies);

    // 2) trial
    const trials = await strategyExecutor.runWithStrategies({
      task: ctx.task,
      strategies,
      currentSkill,
      timeoutMs: ctx.config.iteration.round_timeout * 1000,
      cli: ctx.deps.cli,
      llm: ctx.deps.llm,
      projectRoot: ctx.task.skillDir,
    });
    ctx.writer.writeIter(r, '02_trial_results.json', trials);

    // 3) contrast
    const success = trials.filter((t) => t.passed);
    const failure = trials.filter((t) => !t.passed);
    let delta;
    try {
      delta = await traceAnalyzer.contrast({
        successTraces: success.map((t) => t.trace),
        failureTraces: failure.map((t) => t.trace),
        currentSkill,
        iteration: r,
        llm: ctx.deps.llm,
      });
    } catch (err) {
      // contrast 抛错（解析失败 / LLM 调用失败）→ 本轮短路，但不影响下一轮
      ctx.log.warn(
        { r, err: err instanceof Error ? err.message : String(err) },
        'iter_contrast_failed_fallback_to_skip',
      );
      ctx.writer.writeIter(r, '03_delta_error.json', {
        error: err instanceof Error ? err.message : String(err),
      });
      prevTraces = trials.map((t) => ({ trace: t.trace, passed: t.passed }));
      continue;
    }
    ctx.writer.writeIter(r, '03_delta.json', delta);

    // 4) audit-loop（要求 currentSkill !== null；bootstrap 时 currentSkill 为 placeholder）
    if (currentSkill === null) {
      // R=0 + 无 placeholder: 此时无法走 patch+audit，直接用本轮 trials 推断 first-version
      // 简单实现：跳过本轮 audit-loop，把 currentSkill 设为最小 placeholder 并继续下一轮
      currentSkill = makeBootstrapPlaceholder(ctx.task);
    }
    const loopOut: AuditLoopOutcome = await runAuditLoop({
      currentSkill,
      delta,
      task: ctx.task,
      trials,
      llm: ctx.deps.llm,
      config: ctx.config,
      onPatchAttempt: (info) => {
        const tag = info.parsedOk ? 'ok' : `fail-${info.failureReason ?? 'unknown'}`;
        ctx.writer.writeIterRaw(
          r,
          `patch_attempt_${info.attempt}_${tag.replace(/[^a-zA-Z0-9_-]/g, '_')}.txt`,
          info.rawText,
        );
      },
    });

    if (loopOut.kind === 'short_circuit') {
      ctx.writer.writeIter(r, '06_short_circuit.json', {
        reason: loopOut.reason,
        attempts: loopOut.attempts,
        detail: loopOut.detail,
        lastViolations: loopOut.lastViolations,
      });
      ctx.log.warn(
        {
          r,
          reason: loopOut.reason,
          attempts: loopOut.attempts,
          detail: loopOut.detail,
        },
        'iter_short_circuit',
      );
      // 不 accept，但保留 prevTraces 让下一轮 stress-test
      prevTraces = trials.map((t) => ({ trace: t.trace, passed: t.passed }));
      continue;
    }

    // accept
    ctx.writer.writeIter(r, '04_patched_skill.json', loopOut.skill);
    ctx.writer.writeIter(r, '05_audit_result.json', loopOut.auditResult);
    const record: VersionRecord = {
      iteration: r,
      skillSnapshot: loopOut.skill,
      trialResults: trials,
      auditResult: loopOut.auditResult,
      delta,
      costUsd: 0,
      tokensUsed: ctx.deps.llm.getTokensUsed?.() ?? 0,
      wallClockSeconds: 0,
    };
    ctx.writer.writeIter(r, '06_version_record.json', record);
    accepted.push(record);
    currentSkill = loopOut.skill;
    prevTraces = trials.map((t) => ({ trace: t.trace, passed: t.passed }));

    s = {
      ...s,
      acceptedVersions: [
        ...s.acceptedVersions,
        `runs/${ctx.runId}/iter-${r}/06_version_record.json`,
      ],
      updatedAt: NOW(),
    };
    state.save(s, ctx.config);
  }

  // 5) finalize
  if (accepted.length === 0) {
    ctx.log.warn('iter_no_accepted_versions');
    s = state.transition(s, 'failed');
    state.save(s, ctx.config);
    writeReport({ runId: ctx.runId, config: ctx.config });
    throw new NoAcceptedSkillError();
  }
  const f = finalize(accepted);
  ctx.writer.writeFinal('finalized_skill.json', f.skill);
  ctx.writer.writeFinal('finalized_skill_body.md', renderSkillMd(f.skill));
  ctx.writer.writeFinal('version_records.json', accepted);

  // 6) 量化质量门（对 finalSkill 跑一次 full eval）
  let evalResult: EvalResult | undefined;
  if (ctx.deps.loadEvalCases !== undefined) {
    const cases = await ctx.deps.loadEvalCases(ctx.cr, ctx.config);
    evalResult = await evalRunner.runFullEval({
      cli: ctx.deps.cli,
      llm: ctx.deps.llm,
      skillDir: ctx.task.skillDir,
      projectRoot: ctx.task.skillDir,
      newCases: cases.newCases,
      regressionCases: cases.regressionCases,
      newCasePassThreshold: ctx.config.quality_gate.pass_rates.new_case,
    });
    const gate = qualityGate.check(evalResult, ctx.config);
    if (!gate.passed) {
      ctx.log.warn({ reason: gate.failure?.reason }, 'iter_quality_gate_failed');
      s = state.transition(s, 'failed');
      state.save(s, ctx.config);
      writeReport({ runId: ctx.runId, config: ctx.config });
      return { finalState: s, finalSkill: f.skill, evalResult };
    }
  }

  // 7) publish
  try {
    await ctx.deps.publisher.publish({
      skill: f.skill,
      evalResult: evalResult ?? defaultPassEvalResult(),
      runId: ctx.runId,
      config: ctx.config,
    });
    s = state.transition(s, 'completed');
    if (evalResult) s = { ...s, evalResult };
    state.save(s, ctx.config);
  } catch (err) {
    ctx.log.error({ err: errMsg(err) }, 'iter_publish_failed');
    s = state.transition(s, 'push_failed');
    if (evalResult) s = { ...s, evalResult };
    state.save(s, ctx.config);
  }

  writeReport({ runId: ctx.runId, config: ctx.config });
  return {
    finalState: s,
    finalSkill: f.skill,
    ...(evalResult ? { evalResult } : {}),
  };
}

// ---------- helpers ----------

function createInitialState(
  cr: ChangeRequest,
  runId: string,
  mode: PipelineMode,
): PipelineState {
  return {
    crId: cr.id,
    cr,
    status: 'pending',
    retryCount: 0,
    evalResult: null,
    failureHistory: [],
    startedAt: NOW(),
    updatedAt: NOW(),
    pipelineMode: mode,
    currentIteration: 0,
    acceptedVersions: [],
    iterationCostUsd: 0,
    runId,
  };
}

function makeBootstrapPlaceholder(task: TaskContext): Skill {
  return {
    name: task.skillName,
    description: 'bootstrap placeholder',
    body: `# ${task.skillName}\n`,
    scripts: {},
    references: {},
    sourceDir: task.skillDir,
  };
}

function renderSkillMd(skill: Skill): string {
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n${skill.body.startsWith('\n') ? skill.body.slice(1) : skill.body}`;
}

function defaultPassEvalResult(): EvalResult {
  return {
    newCasePassRate: 1,
    regressionPassRate: 1,
    delta: 0,
    failedCaseIds: [],
  };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// 让 backup 在异常路径可用（保留导出供外部 rollback 调用）
export { backup };
