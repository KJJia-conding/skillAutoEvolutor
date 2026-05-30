/**
 * Orchestrator — 双管道路由 + run_once + daemon。
 *
 * 路由规则：
 *   - fix_output / adjust_trigger → linear pipeline
 *   - enhance_rule / add_rule     → iterative pipeline (mode='iterative')
 *
 * run_once：
 *   1. detectOrphans（processing/iterating 超 ttl 转 error）
 *   2. ChangePoller.poll → 1 条 CR 或 null
 *   3. routeByChangeType → run linear/iterative
 *
 * runBootstrap：CLI 入口，跳过 CR API，直接构造 task + 跑 iterative(mode='bootstrap')
 *
 * runDaemon：node-cron 按 schedule 触发 runOnce；max_instances=1（cron 在 node-cron
 * 里没有原生互斥，用本地布尔锁防重入）。
 */
import * as state from '../core/state.js';
import { runLinear, type LinearDeps } from './linear.js';
import { runIterative, type IterativeDeps } from './iterative.js';
import { loadSkill } from '../core/skill-io.js';
import * as cron from 'node-cron';
import type { Config } from '../core/config.js';
import type { AppLogger } from '../core/logger.js';
import type { ChangeRequest, ChangeType } from '../types/change-request.js';
import type { TaskContext, Skill } from '../types/skill.js';
import type { ChangePoller } from '../transports/change-poller.js';
import type { PipelineMode } from '../types/pipeline-state.js';

export type PipelineRouteKind = 'linear' | 'iterative';

export function routeByChangeType(
  changeType: ChangeType,
  config: Config,
): PipelineRouteKind {
  if (config.iteration.simple_types.includes(changeType)) return 'linear';
  if (config.iteration.iterative_types.includes(changeType)) return 'iterative';
  // 默认走线性（最稳健）
  return 'linear';
}

export interface OrchestratorDeps {
  poller: ChangePoller;
  linearDeps: LinearDeps;
  iterativeDeps: IterativeDeps;
  /**
   * skill 目录解析器；默认 evals/<skill> 同目录平铺；可注入自定义。
   */
  resolveSkillDir?: (cr: ChangeRequest, config: Config) => string;
}

export interface OrchestratorOptions {
  config: Config;
  logger: AppLogger;
  deps: OrchestratorDeps;
  /** 项目根；spawn 子进程的 cwd。 */
  projectRoot: string;
}

/**
 * 跑一次：拉一条 CR → 路由 → 执行。
 *
 * 返回处理结果（none = 没有 CR）。
 */
export async function runOnce(
  opts: OrchestratorOptions,
): Promise<
  | { kind: 'none' }
  | { kind: 'orphans'; reaped: string[] }
  | { kind: 'linear' | 'iterative'; crId: string; status: string }
> {
  const log = opts.logger.child({ phase: 'run_once' });

  // 1) orphans
  const reaped = state.detectOrphans(opts.config);
  if (reaped.length > 0) {
    log.warn({ reaped }, 'orphans_reaped');
  }

  // 2) poll
  const cr = await opts.deps.poller.poll();
  if (cr === null) {
    return reaped.length > 0 ? { kind: 'orphans', reaped } : { kind: 'none' };
  }
  log.info({ crId: cr.id, changeType: cr.change_type }, 'cr_picked');

  // 3) route
  const route = routeByChangeType(cr.change_type, opts.config);
  const skillDir = (opts.deps.resolveSkillDir ?? defaultResolveSkillDir)(
    cr,
    opts.config,
  );

  if (route === 'linear') {
    const r = await runLinear({
      cr,
      skillDir,
      projectRoot: opts.projectRoot,
      config: opts.config,
      logger: opts.logger,
      deps: opts.deps.linearDeps,
    });
    await opts.deps.poller.writeBack(cr.id, r.finalState.status);
    return { kind: 'linear', crId: cr.id, status: r.finalState.status };
  }

  // iterative
  const currentSkill = safeLoadSkill(skillDir);
  const task: TaskContext = buildTaskContext(cr, skillDir, opts.config);
  const r = await runIterative({
    cr,
    currentSkill,
    task,
    config: opts.config,
    logger: opts.logger,
    mode: 'iterative',
    deps: opts.deps.iterativeDeps,
  });
  await opts.deps.poller.writeBack(cr.id, r.finalState.status);
  return { kind: 'iterative', crId: cr.id, status: r.finalState.status };
}

/**
 * Bootstrap 模式：从任务说明 + 样例 + skill 名直接跑迭代管道，不依赖 CR API。
 *
 * skillDir 不存在时自动创建并写入最小 SKILL.md placeholder（让后续阶段能正常工作）。
 */
export async function runBootstrap(opts: {
  task: string;
  sampleInputs: string[];
  skillName: string;
  skillDir: string;
  config: Config;
  logger: AppLogger;
  deps: IterativeDeps;
  projectRoot: string;
}): Promise<{ skill?: Skill; status: string; runId: string }> {
  const cr: ChangeRequest = {
    id: `bootstrap-${opts.skillName}-${Date.now()}`,
    skill: opts.skillName,
    intent: opts.task,
    change_type: 'add_rule',
    target_files: ['SKILL.md'],
    sample_inputs: opts.sampleInputs,
  };
  const taskCtx: TaskContext = buildTaskContext(cr, opts.skillDir, opts.config);
  const r = await runIterative({
    cr,
    currentSkill: null,
    task: taskCtx,
    config: opts.config,
    logger: opts.logger,
    mode: 'bootstrap',
    deps: opts.deps,
    runId: cr.id,
  });
  return {
    runId: cr.id,
    status: r.finalState.status,
    ...(r.finalSkill ? { skill: r.finalSkill } : {}),
  };
}

/**
 * Daemon 模式：按 cron 触发 runOnce，本地布尔锁防重入。
 * 返回 stop() 用于关闭。
 */
export function runDaemon(
  opts: OrchestratorOptions,
): { stop: () => void } {
  const log = opts.logger.child({ phase: 'daemon' });
  let busy = false;
  const task = cron.schedule(opts.config.cron.schedule, async () => {
    if (busy) {
      log.warn('daemon_skip_overlap');
      return;
    }
    busy = true;
    try {
      const r = await runOnce(opts);
      log.info({ result: r.kind }, 'daemon_tick_done');
    } catch (err) {
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        'daemon_tick_error',
      );
    } finally {
      busy = false;
    }
  });
  log.info({ schedule: opts.config.cron.schedule }, 'daemon_started');
  return {
    stop: () => task.stop(),
  };
}

// ---------- helpers ----------

function defaultResolveSkillDir(cr: ChangeRequest, config: Config): string {
  // <evals_root>/../skills/<skill> 或类似惯例；这里用 evals_root 同级 skills/
  // 简单实现：直接用 cr.skill 名拼到 evals_root 的兄弟目录 'skills'
  // 用户可通过 resolveSkillDir 自定义。
  return `${config.paths.evals_root.replace(/\/?$/, '')}/../skills/${cr.skill}`;
}

function buildTaskContext(
  cr: ChangeRequest,
  skillDir: string,
  config: Config,
): TaskContext {
  return {
    skillName: cr.skill,
    skillDir,
    changeType: cr.change_type,
    instruction: cr.intent,
    evalDir: `${config.paths.evals_root}/${cr.skill}`,
    trainEvalSet: {},
    testEvalSet: {},
  };
}

function safeLoadSkill(dir: string): Skill | null {
  try {
    return loadSkill(dir);
  } catch {
    return null;
  }
}

// 让外部识别可路由的 mode（暴露给 CLI）
export type { PipelineMode };
