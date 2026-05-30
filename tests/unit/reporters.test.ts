import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ArtifactWriter } from '../../src/reporters/artifact-writer.js';
import {
  buildReport,
  writeReport,
} from '../../src/reporters/report-builder.js';
import type { Config } from '../../src/core/config.js';

let root: string;
let cfg: Config;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-evol-art-'));
  cfg = {
    paths: {
      backup_dir: path.join(root, 'backup'),
      state_dir: path.join(root, 'state'),
      evals_root: path.join(root, 'evals'),
      runs_root: path.join(root, 'runs'),
    },
  } as unknown as Config;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('artifact-writer', () => {
  it('writes top-level artifacts under runs/<runId>/', () => {
    const w = new ArtifactWriter(cfg, 'r1');
    const p = w.writeTop('00_initial_skill.json', { name: 'x' });
    expect(fs.existsSync(p)).toBe(true);
    expect(p).toContain(path.join('runs', 'r1', '00_initial_skill.json'));
    expect(JSON.parse(fs.readFileSync(p, 'utf-8'))).toEqual({ name: 'x' });
  });

  it('writes per-iter artifacts under runs/<runId>/iter-N/', () => {
    const w = new ArtifactWriter(cfg, 'r2');
    const p = w.writeIter(1, '03_delta.json', { missingGuidance: ['x'] });
    expect(fs.existsSync(p)).toBe(true);
    expect(p).toContain(path.join('iter-1', '03_delta.json'));
  });

  it('overwrites by path on repeated writes', () => {
    const w = new ArtifactWriter(cfg, 'r3');
    w.writeTop('a.json', { v: 1 });
    w.writeTop('a.json', { v: 2 });
    expect(JSON.parse(fs.readFileSync(path.join(w.runDir, 'a.json'), 'utf-8'))).toEqual({
      v: 2,
    });
  });

  it('writeFinal accepts string body for markdown body file', () => {
    const w = new ArtifactWriter(cfg, 'r4');
    const p = w.writeFinal('finalized_skill_body.md', '# Body\n');
    expect(fs.readFileSync(p, 'utf-8')).toBe('# Body\n');
  });

  it('listIterDirs returns sorted iter-* directories', () => {
    const w = new ArtifactWriter(cfg, 'r5');
    w.writeIter(2, 'a.json', {});
    w.writeIter(0, 'a.json', {});
    w.writeIter(10, 'a.json', {});
    const list = w.listIterDirs();
    expect(list.map((x) => x.iter)).toEqual([0, 2, 10]);
  });

  it('writeRunMeta is overwritable', () => {
    const w = new ArtifactWriter(cfg, 'r6');
    w.writeRunMeta({ status: 'starting' });
    w.writeRunMeta({ status: 'running' });
    expect(
      JSON.parse(fs.readFileSync(path.join(w.runDir, 'run_meta.json'), 'utf-8')),
    ).toEqual({ status: 'running' });
  });
});

describe('report-builder', () => {
  it('returns "no iteration artifacts" for empty run', () => {
    const w = new ArtifactWriter(cfg, 'empty');
    fs.mkdirSync(w.runDir, { recursive: true });
    const md = buildReport({ runId: 'empty', config: cfg });
    expect(md).toContain('# Run empty');
    expect(md).toContain('_no iteration artifacts found_');
    expect(md).toContain('_run did not reach finalize stage_');
  });

  it('summarizes a complete run', () => {
    const w = new ArtifactWriter(cfg, 'r-full');
    w.writeRunMeta({ status: 'completed', tokensUsed: 1234 });
    w.writeIter(1, '01_strategies.json', [{ id: 's1' }, { id: 's2' }]);
    w.writeIter(1, '02_trial_results.json', [
      { passed: true },
      { passed: false },
    ]);
    w.writeIter(1, '03_delta.json', {
      missingGuidance: ['x'],
      misleadingGuidance: [],
      uncoveredPatterns: ['y', 'z'],
      reusableCode: [],
    });
    w.writeIter(1, '05_audit_result.json', { passed: true, violations: [] });
    w.writeIter(1, '06_version_record.json', { iteration: 1 });
    w.writeFinal('finalized_skill.json', { name: 'final', body: 'b' });
    w.writeFinal('finalized_skill_body.md', '# Final\n');
    w.writeFinal('version_records.json', [
      {
        iteration: 1,
        tokensUsed: 1234,
        auditResult: { passed: true },
        trialResults: [{ passed: true }, { passed: false }],
      },
    ]);

    const md = buildReport({ runId: 'r-full', config: cfg });
    expect(md).toContain('## Meta');
    expect(md).toContain('### iter-1');
    expect(md).toContain('strategies: 2');
    expect(md).toContain('trials: 1/2 passed');
    expect(md).toContain('Δ: missing=1');
    expect(md).toContain('audit: passed=true');
    expect(md).toContain('accepted: yes');
    expect(md).toContain('## Finalize');
    expect(md).toContain('finalized_skill_body.md');
  });

  it('flags short-circuit when 06_short_circuit.json present', () => {
    const w = new ArtifactWriter(cfg, 'r-sc');
    w.writeIter(1, '01_strategies.json', [{ id: 's1' }]);
    w.writeIter(1, '06_short_circuit.json', { reason: 'audit_no_progress' });
    const md = buildReport({ runId: 'r-sc', config: cfg });
    expect(md).toContain('short-circuit');
    expect(md).toContain('audit_no_progress');
  });

  it('writeReport saves REPORT.md under runs/<runId>/', () => {
    new ArtifactWriter(cfg, 'r-w').writeRunMeta({ ok: true });
    const out = writeReport({ runId: 'r-w', config: cfg });
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.readFileSync(out, 'utf-8')).toContain('# Run r-w');
  });

  it('survives corrupted JSON files (treated as null)', () => {
    const w = new ArtifactWriter(cfg, 'r-bad');
    fs.mkdirSync(path.join(w.runDir, 'iter-1'), { recursive: true });
    fs.writeFileSync(
      path.join(w.runDir, 'iter-1', '03_delta.json'),
      '{ broken',
      'utf-8',
    );
    const md = buildReport({ runId: 'r-bad', config: cfg });
    expect(md).toContain('### iter-1');
  });
});
