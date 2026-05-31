/**
 * Artifact Writer — 把每轮阶段产物写到 `runs/<runId>/iter-<N>/` 与 `99_final/`。
 *
 * 文件命名（与参考项目对齐）：
 *   - 顶层：00_initial_skill.json / 00_task_context.json / run_meta.json
 *   - iter-N：01_strategies.json / 02_trial_results.json / 03_delta.json /
 *             04_patched_skill.json / 05_audit_result.json / 06_version_record.json
 *   - 短路：06_short_circuit.json
 *   - finalize：99_final/finalized_skill.json / finalized_skill_body.md / version_records.json
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Config } from '../core/config.js';

export class ArtifactWriter {
  readonly runDir: string;

  constructor(
    config: Config,
    readonly runId: string,
  ) {
    this.runDir = path.resolve(config.paths.runs_root, runId);
  }

  /** 顶层产物（00_*）。 */
  writeTop(name: string, data: unknown): string {
    return this.writeJson(this.runDir, name, data);
  }

  /** 单轮产物。 */
  writeIter(iter: number, name: string, data: unknown): string {
    const dir = path.join(this.runDir, `iter-${iter}`);
    return this.writeJson(dir, name, data);
  }

  /** 单轮原始文本产物（不做 JSON 序列化）。 */
  writeIterRaw(iter: number, name: string, content: string): string {
    const dir = path.join(this.runDir, `iter-${iter}`);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, content, 'utf-8');
    return filePath;
  }

  /** finalize 产物。 */
  writeFinal(name: string, data: unknown | string): string {
    const dir = path.join(this.runDir, '99_final');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    if (typeof data === 'string') {
      fs.writeFileSync(filePath, data, 'utf-8');
    } else {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    }
    return filePath;
  }

  /** run 元数据：开始时间、配置摘要、状态等；可多次覆写。 */
  writeRunMeta(meta: Record<string, unknown>): string {
    return this.writeJson(this.runDir, 'run_meta.json', meta);
  }

  private writeJson(dir: string, name: string, data: unknown): string {
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    return filePath;
  }

  /** 用于 ReportBuilder 扫描该 run 的所有 iter 目录。 */
  listIterDirs(): { iter: number; dir: string }[] {
    if (!fs.existsSync(this.runDir)) return [];
    const out: { iter: number; dir: string }[] = [];
    for (const entry of fs.readdirSync(this.runDir)) {
      const m = /^iter-(\d+)$/.exec(entry);
      if (!m) continue;
      out.push({
        iter: parseInt(m[1] as string, 10),
        dir: path.join(this.runDir, entry),
      });
    }
    out.sort((a, b) => a.iter - b.iter);
    return out;
  }
}
