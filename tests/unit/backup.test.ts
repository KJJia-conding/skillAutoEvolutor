import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NoBackupError,
  SkillLockedError,
  assertNotLocked,
  backupSkill,
  forceUnlock,
  isLocked,
  rollback,
} from '../../src/core/backup.js';
import type { Config } from '../../src/core/config.js';

function makeCfg(): { config: Config; root: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-evol-bk-'));
  const config = {
    api: { base_url: '', poll_path: '', update_path: '', timeout_seconds: 30 },
    cron: { schedule: '*/30 * * * *' },
    llm: {
      model: 'm',
      max_tokens: 1,
      isolated_model: 'm',
      judge_model: 'm',
    },
    quality_gate: {
      pass_rates: { new_case: 0.85, regression: 0.9, delta: 0.1 },
      max_retries: 3,
    },
    iteration: {
      rounds: 2,
      explore_width: 4,
      max_audit_retries: 2,
      round_timeout: 1800,
      pipeline_timeout: 7200,
      simple_types: [],
      iterative_types: [],
      audit_checks: { enable_check_8: true, enable_check_9: true },
    },
    webhook: { url: '' },
    paths: {
      backup_dir: path.join(root, 'backup'),
      state_dir: path.join(root, 'state'),
      evals_root: path.join(root, 'evals'),
      runs_root: path.join(root, 'runs'),
    },
    orphan: { ttl_seconds: 7200 },
    logging: { level: 'info' },
  } as unknown as Config;
  return {
    config,
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeSkillDir(root: string): string {
  const dir = path.join(root, 'sample-skill');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: x\n---\nbody\n', 'utf-8');
  fs.writeFileSync(path.join(dir, 'scripts', 'foo.ts'), 'export const x = 1;', 'utf-8');
  return dir;
}

describe('backup — backup + rollback round trip', () => {
  let cfg: Config;
  let root: string;
  let cleanup: () => void;

  beforeEach(() => {
    const ctx = makeCfg();
    cfg = ctx.config;
    root = ctx.root;
    cleanup = ctx.cleanup;
  });
  afterEach(() => cleanup());

  it('backupSkill copies entire dir under backup_dir/<runId>/<basename>/', () => {
    const skill = makeSkillDir(root);
    const r = backupSkill(skill, 'run-1', cfg);
    expect(r.reused).toBe(false);
    expect(fs.existsSync(path.join(r.backupPath, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(r.backupPath, 'scripts', 'foo.ts'))).toBe(true);
  });

  it('second backupSkill with same runId is idempotent (reused=true)', () => {
    const skill = makeSkillDir(root);
    backupSkill(skill, 'run-1', cfg);
    const r2 = backupSkill(skill, 'run-1', cfg);
    expect(r2.reused).toBe(true);
  });

  it('rollback restores files and writes .rolled_back marker', () => {
    const skill = makeSkillDir(root);
    backupSkill(skill, 'run-2', cfg);

    // 模拟修改
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: y\n---\nchanged\n', 'utf-8');
    fs.writeFileSync(path.join(skill, 'scripts', 'foo.ts'), 'export const x = 99;', 'utf-8');

    rollback(skill, 'run-2', cfg);

    expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8')).toContain('name: x');
    expect(fs.readFileSync(path.join(skill, 'scripts', 'foo.ts'), 'utf-8')).toContain('x = 1');
    expect(isLocked('run-2', cfg)).toBe(true);
  });

  it('rollback removes files added after backup (clean restore)', () => {
    const skill = makeSkillDir(root);
    backupSkill(skill, 'run-3', cfg);

    fs.writeFileSync(path.join(skill, 'NEW.md'), 'extra\n', 'utf-8');
    rollback(skill, 'run-3', cfg);

    expect(fs.existsSync(path.join(skill, 'NEW.md'))).toBe(false);
    expect(fs.existsSync(path.join(skill, 'SKILL.md'))).toBe(true);
  });

  it('rollback throws NoBackupError when no backup exists', () => {
    const skill = makeSkillDir(root);
    expect(() => rollback(skill, 'never-backed', cfg)).toThrowError(
      NoBackupError,
    );
  });
});

describe('backup — locking', () => {
  let cfg: Config;
  let root: string;
  let cleanup: () => void;

  beforeEach(() => {
    const ctx = makeCfg();
    cfg = ctx.config;
    root = ctx.root;
    cleanup = ctx.cleanup;
  });
  afterEach(() => cleanup());

  it('backupSkill on a locked run throws SkillLockedError', () => {
    const skill = makeSkillDir(root);
    backupSkill(skill, 'run-lock', cfg);
    rollback(skill, 'run-lock', cfg);
    expect(isLocked('run-lock', cfg)).toBe(true);
    expect(() => backupSkill(skill, 'run-lock', cfg)).toThrowError(
      SkillLockedError,
    );
  });

  it('forceUnlock removes marker and returns true; second call returns false', () => {
    const skill = makeSkillDir(root);
    backupSkill(skill, 'run-fu', cfg);
    rollback(skill, 'run-fu', cfg);

    expect(forceUnlock('run-fu', cfg)).toBe(true);
    expect(isLocked('run-fu', cfg)).toBe(false);
    expect(forceUnlock('run-fu', cfg)).toBe(false);
  });

  it('assertNotLocked passes for fresh run, throws after lock', () => {
    const skill = makeSkillDir(root);
    expect(() => assertNotLocked('run-an', cfg)).not.toThrow();
    backupSkill(skill, 'run-an', cfg);
    rollback(skill, 'run-an', cfg);
    expect(() => assertNotLocked('run-an', cfg)).toThrowError(SkillLockedError);
  });

  it('isLocked returns false for unknown runId', () => {
    expect(isLocked('never-existed', cfg)).toBe(false);
  });
});

describe('backup — error paths', () => {
  it('backupSkill throws when source skillDir does not exist', () => {
    const ctx = makeCfg();
    try {
      expect(() =>
        backupSkill('/__nope__/skill', 'run-x', ctx.config),
      ).toThrowError(/source skillDir not found/);
    } finally {
      ctx.cleanup();
    }
  });
});
