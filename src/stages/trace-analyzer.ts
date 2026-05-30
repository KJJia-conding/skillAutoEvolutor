/**
 * Trace Analyzer — 成功/失败 trace 对比抽 Δ（论文 §3.2.2 / 公式 (2)）。
 *
 * 责任：把 success / failure trace 集合喂给 LLM，让 LLM 输出 Delta：
 *   - missingGuidance：赢家有但输家缺的指引
 *   - misleadingGuidance：当前 skill 中误导 Agent 的指引
 *   - uncoveredPatterns：未被 skill 覆盖的输入/任务模式
 *   - reusableCode：可抽到 scripts/ 的复用片段
 *
 * Prompt 模式：
 *   - r=0：合成首代 skill（"赢家知道但输家缺什么"）
 *   - r>0：当前 skill 在哪里误导/不够具体
 *
 * 关键过滤：候选特征"仅靠预训练就能得到"则丢弃（在 prompt 中明确要求 LLM 自查）。
 * 边界：success 或 failure 为空时退化处理。
 *
 * 参考 music-skills-eval_new/automation/trace_analyzer.py。
 */
import { DeltaSchema, type Delta } from '../types/delta.js';
import type { Trace } from '../types/trial.js';
import type { Skill } from '../types/skill.js';
import type { LlmClient } from '../core/llm-client.js';

export class TraceAnalyzeParseError extends Error {
  constructor(detail: string) {
    super(`failed to parse Delta from LLM: ${detail}`);
    this.name = 'TraceAnalyzeParseError';
  }
}

export interface ContrastOptions {
  successTraces: Trace[];
  failureTraces: Trace[];
  /** 当前 skill；R=0 时传 null（合成模式）。 */
  currentSkill: Skill | null;
  /** 当前轮次（0-indexed）。 */
  iteration: number;
  llm: LlmClient;
  /** 重试次数；默认 1。 */
  maxRetries?: number;
}

export async function contrast(opts: ContrastOptions): Promise<Delta> {
  const maxRetries = opts.maxRetries ?? 1;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const r = await opts.llm.call({
        system: buildSystemPrompt(opts.iteration, opts.currentSkill === null),
        messages: [{ role: 'user', content: buildUserPrompt(opts) }],
        maxTokens: 2048,
      });
      return parseDelta(r.text, allTraceIds(opts));
    } catch (err) {
      lastErr = err;
      if (!(err instanceof TraceAnalyzeParseError)) throw err;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new TraceAnalyzeParseError(String(lastErr ?? 'unknown'));
}

function buildSystemPrompt(iteration: number, bootstrap: boolean): string {
  const lines = [
    'You are a careful trace analyst.',
    'You compare successful vs failing trial traces and output a Delta JSON.',
    '',
    'Delta schema:',
    '{"missingGuidance":[...], "misleadingGuidance":[...], "uncoveredPatterns":[...], "reusableCode":[...], "sourceTraceIds":[...]}',
    '',
    'Hard rules:',
    '- Reply ONLY with a JSON object matching the schema. No prose.',
    '- DROP any candidate that the model could have produced from pre-training alone (i.e. it does not require evidence from these traces).',
    '- Each item should be a single concrete sentence or snippet, not a paragraph.',
  ];
  if (bootstrap) {
    lines.push(
      '- BOOTSTRAP mode (iteration 0, no prior skill): focus on what winners knew that losers missed; the output will be distilled into the first-version skill.',
    );
  } else {
    lines.push(
      `- Iteration ${iteration} mode: assume there IS a current skill provided below; identify where it MISLEADS / under-specifies / fails to guide the agent.`,
    );
  }
  return lines.join('\n');
}

function buildUserPrompt(opts: ContrastOptions): string {
  const parts: string[] = [];
  if (opts.currentSkill !== null) {
    parts.push(`# Current skill (truncated body)`);
    parts.push(opts.currentSkill.body.slice(0, 2000));
    parts.push('');
  }
  parts.push(`# Successful traces (${opts.successTraces.length})`);
  parts.push(summarizeTraces(opts.successTraces, true));
  parts.push('');
  parts.push(`# Failing traces (${opts.failureTraces.length})`);
  parts.push(summarizeTraces(opts.failureTraces, false));
  parts.push('');
  if (opts.successTraces.length === 0) {
    parts.push(
      '> success set EMPTY — focus on missingGuidance gaps that would have helped the failures.',
    );
  } else if (opts.failureTraces.length === 0) {
    parts.push(
      '> failure set EMPTY — focus on reusableCode that all winners share.',
    );
  }
  return parts.join('\n');
}

function summarizeTraces(traces: Trace[], _success: boolean): string {
  if (traces.length === 0) return '(none)';
  return traces
    .slice(0, 6) // 控制上下文窗口
    .map((t, i) => {
      const tools = t.toolCalls.map((c) => c.tool).join(',') || '-';
      const out = t.finalOutput.slice(0, 400).replace(/\n/g, ' ');
      return `- trace ${i + 1} [strategyId=${t.strategyId}] turns=${t.turns} tools=[${tools}] output="${out}"`;
    })
    .join('\n');
}

function parseDelta(text: string, validIds: Set<string>): Delta {
  const candidates = [text.trim()];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence && typeof fence[1] === 'string') candidates.push(fence[1].trim());
  const lb = text.indexOf('{');
  const rb = text.lastIndexOf('}');
  if (lb !== -1 && rb > lb) candidates.push(text.slice(lb, rb + 1));

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      const validated = DeltaSchema.parse(parsed);
      // 过滤无效 sourceTraceIds（保留与 valid 集合的交集）
      validated.sourceTraceIds = validated.sourceTraceIds.filter((id) =>
        validIds.has(id),
      );
      return validated;
    } catch {
      continue;
    }
  }
  throw new TraceAnalyzeParseError('no candidate parsed as Delta');
}

function allTraceIds(opts: ContrastOptions): Set<string> {
  const set = new Set<string>();
  for (const t of opts.successTraces) set.add(t.strategyId);
  for (const t of opts.failureTraces) set.add(t.strategyId);
  return set;
}
