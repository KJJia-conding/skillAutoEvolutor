/**
 * State machine — PipelineState 原子持久化 + 合法转移校验 + 僵尸检测。
 *
 * 三大保证：
 *   1. **原子写入**：tmp 文件 + fs.rename 原子覆盖，崩溃半写入不污染主文件。
 *   2. **转移合法性**：违法转移直接抛错，避免状态机错乱。
 *   3. **僵尸检测**：processing / iterating 超 ttl 自动转 error，防止卡死。
 *
 * 一文件一 cr_id：`<config.paths.state_dir>/<crId>.json`。
 *
 * 参考 music-skills-eval_new/automation/state.py + automation/orchestrator._detect_orphans。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PipelineStateSchema,
  type PipelineState,
} from '../types/pipeline-state.js';
import type { CRStatus } from '../types/change-request.js';
import type { Config } from './config.js';

/**
 * 合法转移表。终态（completed / failed / error / push_failed）不允许再转出。
 *
 *   pending    → processing
 *   processing → completed | failed | error | push_failed | iterating
 *   iterating  → iterating | completed | failed | error
 */
const TRANSITIONS: Record<CRStatus, ReadonlyArray<CRStatus>> = {
  pending: ['processing'],
  processing: ['completed', 'failed', 'error', 'push_failed', 'iterating'],
  iterating: ['iterating', 'completed', 'failed', 'error'],
  completed: [],
  failed: [],
  error: [],
  push_failed: [],
};

export class IllegalTransitionError extends Error {
  constructor(from: CRStatus, to: CRStatus) {
    super(`illegal transition: ${from} → ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

function stateDir(config: Config): string {
  return path.resolve(config.paths.state_dir);
}

function statePath(crId: string, config: Config): string {
  return path.join(stateDir(config), `${crId}.json`);
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * 把状态文件原子写入磁盘。
 *
 * 流程：
 *   1. 写入 `<crId>.json.tmp.<unique>`
 *   2. fs.renameSync 覆盖到 `<crId>.json`（POSIX/Windows 都是原子操作）
 *   3. 异常时清理 tmp 文件
 *
 * 调用方负责传入有效 PipelineState；本函数会再做一次 schema 解析，
 * 既保证写入数据可被 load 还原，也帮助上游早暴露 schema 错误。
 */
export function save(state: PipelineState, config: Config): void {
  // 校验一遍以保证落盘的数据合法。
  const validated = PipelineStateSchema.parse(state);

  const dir = stateDir(config);
  ensureDir(dir);

  const finalPath = statePath(validated.crId, config);
  const tmpPath = `${finalPath}.tmp.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}`;

  const data = JSON.stringify(validated, null, 2);
  try {
    fs.writeFileSync(tmpPath, data, 'utf-8');
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    // 清理半写入的 tmp，主文件保持不动。
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 清理失败不再抛二次错误。
    }
    throw err;
  }
}

/**
 * 按 cr_id 读取状态文件。不存在返回 null（不抛错）。
 */
export function load(crId: string, config: Config): PipelineState | null {
  const finalPath = statePath(crId, config);
  if (!fs.existsSync(finalPath)) return null;
  const text = fs.readFileSync(finalPath, 'utf-8');
  const parsed = JSON.parse(text);
  return PipelineStateSchema.parse(parsed);
}

/**
 * 状态转移：返回新 state（不可变），违法转移抛 IllegalTransitionError。
 *
 * 同时刷新 updatedAt；其他业务字段（retryCount / failureHistory / currentIteration
 * / acceptedVersions / iterationCostUsd）由调用方按需修改。
 */
export function transition(
  state: PipelineState,
  to: CRStatus,
): PipelineState {
  const allowed = TRANSITIONS[state.status];
  if (!allowed.includes(to)) {
    throw new IllegalTransitionError(state.status, to);
  }
  return {
    ...state,
    status: to,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 僵尸检测：扫 state_dir，把 processing / iterating 状态在 ttlSeconds 之前
 * 最后更新过的状态文件转 error，并落盘。
 *
 * 返回受影响的 crId 列表，方便上游告警。
 */
export function detectOrphans(
  config: Config,
  ttlSeconds = config.orphan.ttl_seconds,
): string[] {
  const dir = stateDir(config);
  if (!fs.existsSync(dir)) return [];

  const now = Date.now();
  const ttlMs = ttlSeconds * 1000;
  const affected: string[] = [];

  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    const crId = entry.slice(0, -'.json'.length);
    let st: PipelineState | null;
    try {
      st = load(crId, config);
    } catch {
      // 损坏的状态文件跳过（保留以便人工排查）
      continue;
    }
    if (st === null) continue;
    if (st.status !== 'processing' && st.status !== 'iterating') continue;

    const updatedAtMs = Date.parse(st.updatedAt);
    if (Number.isNaN(updatedAtMs)) continue;
    if (now - updatedAtMs < ttlMs) continue;

    const next: PipelineState = {
      ...st,
      status: 'error',
      updatedAt: new Date().toISOString(),
    };
    save(next, config);
    affected.push(crId);
  }

  return affected;
}
