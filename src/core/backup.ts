/**
 * Backup + rollback + .rolled_back 闭锁。
 *
 * 设计：
 *   - 按 runId（线性管道下与 crId 等同）做目录隔离备份：
 *     `<config.paths.backup_dir>/<runId>/<original-skill-dir-basename>/...`
 *   - rollback 后落 `.rolled_back` 标记于 `<backup_dir>/<runId>/`
 *   - 任何修改前调用 `assertNotLocked(runId)` 拒绝二次修改
 *
 * 公开 API：
 *   - backupSkill(skillDir, runId, config)
 *   - rollback(skillDir, runId, config)
 *   - isLocked(runId, config) → boolean
 *   - forceUnlock(runId, config) → boolean (true 表示曾经存在闭锁并被解除)
 *
 * 参考 music-skills-eval_new/automation/skill_modifier.py 的备份/回滚逻辑。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Config } from './config.js';

const ROLLED_BACK_MARKER = '.rolled_back';

export class SkillLockedError extends Error {
  constructor(runId: string) {
    super(
      `skill is locked by .rolled_back marker for run ${runId}; ` +
        `further modifications are forbidden until --force-unlock is used`,
    );
    this.name = 'SkillLockedError';
  }
}

export class NoBackupError extends Error {
  constructor(runId: string) {
    super(`no backup found for run ${runId}; cannot rollback`);
    this.name = 'NoBackupError';
  }
}

function backupRoot(runId: string, config: Config): string {
  return path.resolve(config.paths.backup_dir, runId);
}

function backupTargetDir(skillDir: string, runId: string, config: Config): string {
  return path.join(backupRoot(runId, config), path.basename(skillDir));
}

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
    // 软链/socket 等忽略。
  }
}

function emptyDirContents(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

/**
 * 备份 skillDir 到 `<backup>/<runId>/<basename>/`。
 *
 * 行为：
 *   - 若闭锁（已 rollback）→ 抛 SkillLockedError
 *   - 若该 runId 下目标 backup 已存在（重试场景）→ 不重复备份，直接返回
 *   - skillDir 不存在 → 抛错（不应静默通过）
 */
export function backupSkill(
  skillDir: string,
  runId: string,
  config: Config,
): { backupPath: string; reused: boolean } {
  if (isLocked(runId, config)) {
    throw new SkillLockedError(runId);
  }
  if (!fs.existsSync(skillDir)) {
    throw new Error(`backupSkill: source skillDir not found: ${skillDir}`);
  }
  const target = backupTargetDir(skillDir, runId, config);
  if (fs.existsSync(target)) {
    return { backupPath: target, reused: true };
  }
  copyDirRecursive(skillDir, target);
  return { backupPath: target, reused: false };
}

/**
 * 从备份恢复 skillDir，并落 `.rolled_back` 标记于 `<backup>/<runId>/`。
 *
 * 行为：
 *   - 已闭锁 → 仍允许（rollback 应该幂等）
 *   - 没有备份 → 抛 NoBackupError
 *   - 恢复时先清空当前 skillDir 内容，再从 backup 拷回，避免老文件残留
 */
export function rollback(
  skillDir: string,
  runId: string,
  config: Config,
): void {
  const target = backupTargetDir(skillDir, runId, config);
  if (!fs.existsSync(target)) {
    throw new NoBackupError(runId);
  }
  // 不直接 rm -rf skillDir，避免误删上层符号；只清内部内容再回填。
  if (fs.existsSync(skillDir)) {
    emptyDirContents(skillDir);
  } else {
    fs.mkdirSync(skillDir, { recursive: true });
  }
  copyDirRecursive(target, skillDir);
  fs.writeFileSync(
    path.join(backupRoot(runId, config), ROLLED_BACK_MARKER),
    new Date().toISOString(),
    'utf-8',
  );
}

/** 是否已闭锁（存在 `.rolled_back` 标记）。 */
export function isLocked(runId: string, config: Config): boolean {
  return fs.existsSync(path.join(backupRoot(runId, config), ROLLED_BACK_MARKER));
}

/**
 * 删除闭锁标记。返回是否曾经存在闭锁（true 即解除成功）。
 * 仅用于 CLI `force-unlock` 场景，业务流水线不应直接调用。
 */
export function forceUnlock(runId: string, config: Config): boolean {
  const marker = path.join(backupRoot(runId, config), ROLLED_BACK_MARKER);
  if (!fs.existsSync(marker)) return false;
  fs.unlinkSync(marker);
  return true;
}

/** 任何修改前先调用，闭锁则抛 SkillLockedError。 */
export function assertNotLocked(runId: string, config: Config): void {
  if (isLocked(runId, config)) throw new SkillLockedError(runId);
}
