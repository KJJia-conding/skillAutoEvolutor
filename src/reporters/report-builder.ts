/**
 * Report Builder — 聚合 runs/<runId>/ 下的阶段产物，输出 REPORT.md。
 *
 * 报告结构（最简版）：
 *   # Run <runId>
 *   ## Meta
 *   ## Iterations
 *     ### iter-N
 *       - strategies / trials 通过率 / Δ 摘要 / audit / accepted？
 *   ## Finalize
 *   ## Footer (cost / tokens / wall clock)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ArtifactWriter } from './artifact-writer.js';
import type { Config } from '../core/config.js';

export interface ReportBuildOptions {
  runId: string;
  config: Config;
}

export function buildReport(opts: ReportBuildOptions): string {
  const writer = new ArtifactWriter(opts.config, opts.runId);
  const sections: string[] = [];

  sections.push(`# Run ${opts.runId}`);

  // Meta
  const metaPath = path.join(writer.runDir, 'run_meta.json');
  if (fs.existsSync(metaPath)) {
    const meta = readJsonSafe(metaPath);
    sections.push('## Meta');
    sections.push('```json');
    sections.push(JSON.stringify(meta, null, 2));
    sections.push('```');
  }

  // Iterations
  const iters = writer.listIterDirs();
  sections.push('## Iterations');
  if (iters.length === 0) {
    sections.push('_no iteration artifacts found_');
  } else {
    for (const { iter, dir } of iters) {
      sections.push(`### iter-${iter}`);
      sections.push(formatIter(dir));
    }
  }

  // Finalize
  const finalDir = path.join(writer.runDir, '99_final');
  if (fs.existsSync(finalDir)) {
    sections.push('## Finalize');
    const skillBody = path.join(finalDir, 'finalized_skill_body.md');
    if (fs.existsSync(skillBody)) {
      sections.push(`Final skill body: \`99_final/finalized_skill_body.md\``);
    }
    const records = readJsonSafe(path.join(finalDir, 'version_records.json'));
    if (records !== null) {
      sections.push('```json');
      sections.push(JSON.stringify(summarizeRecords(records), null, 2));
      sections.push('```');
    } else {
      sections.push('_finalize artifacts incomplete_');
    }
  } else {
    sections.push('## Finalize');
    sections.push('_run did not reach finalize stage_');
  }

  return sections.join('\n\n') + '\n';
}

/**
 * 读 buildReport() 输出并写到 runs/<runId>/REPORT.md。返回写入路径。
 */
export function writeReport(opts: ReportBuildOptions): string {
  const writer = new ArtifactWriter(opts.config, opts.runId);
  const md = buildReport(opts);
  const out = path.join(writer.runDir, 'REPORT.md');
  fs.mkdirSync(writer.runDir, { recursive: true });
  fs.writeFileSync(out, md, 'utf-8');
  return out;
}

// ---------- helpers ----------

function formatIter(dir: string): string {
  const lines: string[] = [];

  const strategies = readJsonSafe(path.join(dir, '01_strategies.json'));
  if (Array.isArray(strategies)) {
    lines.push(`- strategies: ${strategies.length}`);
  }

  const trials = readJsonSafe(path.join(dir, '02_trial_results.json'));
  if (Array.isArray(trials)) {
    const passed = trials.filter(
      (t) => (t as { passed?: boolean }).passed === true,
    ).length;
    lines.push(`- trials: ${passed}/${trials.length} passed`);
  }

  const delta = readJsonSafe(path.join(dir, '03_delta.json'));
  if (delta !== null && typeof delta === 'object') {
    const d = delta as Record<string, unknown[]>;
    lines.push(
      `- Δ: missing=${len(d.missingGuidance)} misleading=${len(d.misleadingGuidance)} uncovered=${len(d.uncoveredPatterns)} reusable=${len(d.reusableCode)}`,
    );
  }

  const audit = readJsonSafe(path.join(dir, '05_audit_result.json'));
  if (audit !== null && typeof audit === 'object') {
    const a = audit as { passed?: boolean; violations?: unknown[] };
    lines.push(
      `- audit: passed=${a.passed === true} violations=${(a.violations ?? []).length}`,
    );
  }

  const sc = readJsonSafe(path.join(dir, '06_short_circuit.json'));
  if (sc !== null) {
    lines.push(`- **short-circuit**: ${JSON.stringify(sc)}`);
  }

  const ver = readJsonSafe(path.join(dir, '06_version_record.json'));
  if (ver !== null) {
    lines.push('- accepted: yes');
  }

  if (lines.length === 0) return '_no artifacts in this iter_';
  return lines.join('\n');
}

function len(x: unknown): number {
  return Array.isArray(x) ? x.length : 0;
}

function summarizeRecords(records: unknown): unknown {
  if (!Array.isArray(records)) return records;
  return records.map((r) => {
    const rec = r as Record<string, unknown>;
    return {
      iteration: rec.iteration,
      tokensUsed: rec.tokensUsed,
      auditPassed: (rec.auditResult as { passed?: boolean } | undefined)?.passed,
      trialsPassed: Array.isArray(rec.trialResults)
        ? (rec.trialResults as Array<{ passed?: boolean }>).filter((t) => t.passed)
            .length
        : 0,
    };
  });
}

function readJsonSafe(filePath: string): unknown {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}
