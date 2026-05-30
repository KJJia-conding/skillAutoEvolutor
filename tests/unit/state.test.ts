import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  IllegalTransitionError,
  detectOrphans,
  load,
  save,
  transition,
} from '../../src/core/state.js';
import type { Config } from '../../src/core/config.js';
import type { PipelineState } from '../../src/types/pipeline-state.js';

// ---------- helpers ----------

function makeTmpConfig(): { config: Config; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-evol-state-'));
  const stateDir = path.join(root, 'state');
  const config = {
    api: {
      base_url: '',
      poll_path: '',
      update_path: '',
      timeout_seconds: 30,
    },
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
      simple_types: ['fix_output', 'adjust_trigger'],
      iterative_types: ['enhance_rule', 'add_rule'],
      audit_checks: { enable_check_8: true, enable_check_9: true },
    },
    webhook: { url: '' },
    paths: {
      backup_dir: path.join(root, 'backup'),
      state_dir: stateDir,
      evals_root: path.join(root, 'evals'),
      runs_root: path.join(root, 'runs'),
    },
    orphan: { ttl_seconds: 7200 },
    logging: { level: 'info' },
  } as unknown as Config;
  return {
    config,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeState(
  overrides: Partial<PipelineState> = {},
): PipelineState {
  const now = '2026-05-30T12:00:00.000Z';
  return {
    crId: 'cr-1',
    cr: {
      id: 'cr-1',
      skill: 's',
      intent: 'do it',
      change_type: 'enhance_rule',
      target_files: [],
      sample_inputs: [],
    },
    status: 'pending',
    retryCount: 0,
    evalResult: null,
    failureHistory: [],
    startedAt: now,
    updatedAt: now,
    pipelineMode: 'linear',
    currentIteration: 0,
    acceptedVersions: [],
    iterationCostUsd: 0,
    runId: 'cr-1',
    ...overrides,
  };
}

// ---------- tests ----------

describe('state — save/load round trip', () => {
  let cfg: Config;
  let cleanup: () => void;
  beforeEach(() => {
    const ctx = makeTmpConfig();
    cfg = ctx.config;
    cleanup = ctx.cleanup;
  });
  afterEach(() => cleanup());

  it('save then load returns identical state', () => {
    const s = makeState();
    save(s, cfg);
    const loaded = load('cr-1', cfg);
    expect(loaded).toEqual(s);
  });

  it('load returns null for unknown crId', () => {
    expect(load('does-not-exist', cfg)).toBeNull();
  });

  it('save creates state_dir if missing', () => {
    fs.rmSync(cfg.paths.state_dir, { recursive: true, force: true });
    expect(fs.existsSync(cfg.paths.state_dir)).toBe(false);
    save(makeState(), cfg);
    expect(fs.existsSync(cfg.paths.state_dir)).toBe(true);
  });

  it('save leaves no .tmp leftovers in happy path', () => {
    save(makeState(), cfg);
    const entries = fs.readdirSync(cfg.paths.state_dir);
    for (const e of entries) {
      expect(e).not.toMatch(/\.tmp\./);
    }
  });
});

describe('state — atomic write under failure', () => {
  let cfg: Config;
  let cleanup: () => void;
  beforeEach(() => {
    const ctx = makeTmpConfig();
    cfg = ctx.config;
    cleanup = ctx.cleanup;
  });
  afterEach(() => cleanup());

  it('rename failure does not corrupt previous main file', () => {
    // 第一次 save 成功，主文件就位。
    save(makeState({ status: 'pending' }), cfg);
    const finalPath = path.join(cfg.paths.state_dir, 'cr-1.json');
    const beforeText = fs.readFileSync(finalPath, 'utf-8');

    // 让第二次写入触发真实失败：把 state_dir 短暂替换成同名只读文件，
    // 这样 mkdirSync(dir, recursive: true) 在 Windows 也会因路径已是文件而抛错，
    // 同时不会污染已经存在的主文件（因为我们先 rename 旧主文件出去）。
    const dir = cfg.paths.state_dir;
    const stash = `${dir}.stash-${Date.now()}`;
    fs.renameSync(dir, stash);
    fs.writeFileSync(dir, 'placeholder', 'utf-8');

    let threw = false;
    try {
      save(makeState({ status: 'processing' }), cfg);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);

    // 恢复目录。
    fs.unlinkSync(dir);
    fs.renameSync(stash, dir);

    // 主文件保持上一次成功写入的内容。
    const afterText = fs.readFileSync(finalPath, 'utf-8');
    expect(afterText).toBe(beforeText);

    // 不应残留 .tmp。
    const leftovers = fs
      .readdirSync(cfg.paths.state_dir)
      .filter((e) => e.includes('.tmp.'));
    expect(leftovers).toEqual([]);
  });
});

describe('state — transition rules', () => {
  it('pending → processing legal', () => {
    const s = makeState({ status: 'pending' });
    const next = transition(s, 'processing');
    expect(next.status).toBe('processing');
    expect(next.updatedAt).not.toBe(s.updatedAt);
  });

  it('processing → completed legal', () => {
    const next = transition(makeState({ status: 'processing' }), 'completed');
    expect(next.status).toBe('completed');
  });

  it('processing → iterating legal', () => {
    const next = transition(makeState({ status: 'processing' }), 'iterating');
    expect(next.status).toBe('iterating');
  });

  it('iterating → iterating legal (next round)', () => {
    const next = transition(makeState({ status: 'iterating' }), 'iterating');
    expect(next.status).toBe('iterating');
  });

  it('pending → completed illegal', () => {
    expect(() =>
      transition(makeState({ status: 'pending' }), 'completed'),
    ).toThrowError(IllegalTransitionError);
  });

  it('terminal status (completed) cannot transition', () => {
    for (const to of [
      'pending',
      'processing',
      'completed',
      'failed',
      'error',
      'push_failed',
      'iterating',
    ] as const) {
      expect(() =>
        transition(makeState({ status: 'completed' }), to),
      ).toThrowError(IllegalTransitionError);
    }
  });

  it('does not mutate original state', () => {
    const s = makeState({ status: 'pending' });
    const next = transition(s, 'processing');
    expect(s.status).toBe('pending');
    expect(next).not.toBe(s);
  });
});

describe('state — detectOrphans', () => {
  let cfg: Config;
  let cleanup: () => void;
  beforeEach(() => {
    const ctx = makeTmpConfig();
    cfg = ctx.config;
    cleanup = ctx.cleanup;
  });
  afterEach(() => cleanup());

  it('reaps processing state older than ttl', () => {
    const ancient = '2026-01-01T00:00:00.000Z';
    save(
      makeState({ crId: 'old', runId: 'old', status: 'processing', updatedAt: ancient }),
      cfg,
    );
    save(
      makeState({
        crId: 'fresh',
        runId: 'fresh',
        status: 'processing',
        updatedAt: new Date().toISOString(),
      }),
      cfg,
    );
    const affected = detectOrphans(cfg, 7200);
    expect(affected).toEqual(['old']);
    const reaped = load('old', cfg);
    expect(reaped?.status).toBe('error');
    const fresh = load('fresh', cfg);
    expect(fresh?.status).toBe('processing');
  });

  it('reaps iterating state older than ttl', () => {
    const ancient = '2026-01-01T00:00:00.000Z';
    save(
      makeState({
        crId: 'iter-old',
        runId: 'iter-old',
        status: 'iterating',
        pipelineMode: 'iterative',
        updatedAt: ancient,
      }),
      cfg,
    );
    expect(detectOrphans(cfg, 7200)).toEqual(['iter-old']);
    expect(load('iter-old', cfg)?.status).toBe('error');
  });

  it('ignores terminal statuses', () => {
    const ancient = '2026-01-01T00:00:00.000Z';
    save(
      makeState({
        crId: 'done',
        runId: 'done',
        status: 'completed',
        updatedAt: ancient,
      }),
      cfg,
    );
    expect(detectOrphans(cfg, 7200)).toEqual([]);
    expect(load('done', cfg)?.status).toBe('completed');
  });

  it('returns [] when state_dir does not exist', () => {
    fs.rmSync(cfg.paths.state_dir, { recursive: true, force: true });
    expect(detectOrphans(cfg)).toEqual([]);
  });

  it('skips corrupted state files without throwing', () => {
    fs.mkdirSync(cfg.paths.state_dir, { recursive: true });
    fs.writeFileSync(
      path.join(cfg.paths.state_dir, 'broken.json'),
      '{ not json',
      'utf-8',
    );
    expect(() => detectOrphans(cfg)).not.toThrow();
  });
});
