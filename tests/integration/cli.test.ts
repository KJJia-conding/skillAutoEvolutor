import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CLI = path.resolve(REPO_ROOT, 'src', 'cli.ts');
// 用 node 直接调 tsx 的 ESM loader js（跨平台）
const TSX_CLI = path.resolve(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function runCli(args: string[], opts: { env?: Record<string, string> } = {}) {
  const r = spawnSync('node', [TSX_CLI, CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: { ...process.env, ...(opts.env ?? {}) },
    timeout: 30_000,
  });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('cli smoke', () => {
  it('--version prints semver', () => {
    const r = runCli(['--version']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('--help lists all five subcommands', () => {
    const r = runCli(['--help']);
    expect(r.code).toBe(0);
    for (const sub of ['bootstrap', 'iterate', 'run', 'daemon', 'force-unlock']) {
      expect(r.stdout).toContain(sub);
    }
  });

  it('bootstrap fails with non-zero code when --task missing', () => {
    const r = runCli(['bootstrap']);
    expect(r.code).not.toBe(0);
  });

  it('iterate fails with non-zero code on invalid --type', () => {
    const r = runCli([
      'iterate',
      '--skill',
      '/nope',
      '--intent',
      'x',
      '--type',
      'invalid_kind',
    ]);
    expect(r.code).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/invalid --type/);
  });
});
