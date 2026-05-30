/**
 * Eval Case Generator — bootstrap 评测集生成器。
 *
 * 责任：
 *   - 给定任务说明 + 样例输入，调 LLM 生成 trigger 评测用例（query + shouldTrigger
 *     正反例）+ output 评测用例（query + assertions）
 *   - 生成结果落到 `<evals_root>/<skill>/temp_new_cases.json`，**不覆盖**已有
 *     正式评测文件（output_evals.json / trigger_evals.json）
 *   - 至少 minCount 条；不足重试一次；仍不足抛 InsufficientCasesError
 *
 * 设计要点：
 *   - 所有 LLM 输出按"先尝试整体 JSON 解析，失败则截 ```json 块"两步策略
 *   - 解析后用 zod 再校验（沿用 EvalCaseSchema）
 *
 * 参考 music-skills-eval_new/automation/eval_case_generator.py 的最小条数 + 重试逻辑。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { EvalCaseSchema, type EvalCase } from '../types/version.js';
import type { LlmClient } from '../core/llm-client.js';

export class InsufficientCasesError extends Error {
  constructor(want: number, got: number, kind: 'trigger' | 'output') {
    super(
      `LLM produced only ${got} ${kind} cases after retry (need ${want})`,
    );
    this.name = 'InsufficientCasesError';
  }
}

export class EvalGenParseError extends Error {
  constructor(detail: string) {
    super(`failed to parse LLM output as eval cases: ${detail}`);
    this.name = 'EvalGenParseError';
  }
}

const TriggerCasesArraySchema = z.array(EvalCaseSchema).min(1);
const OutputCasesArraySchema = z.array(EvalCaseSchema).min(1);

export interface GenerateOptions {
  task: string;
  sampleInputs: string[];
  llm: LlmClient;
  /** 最少条数；不足触发一次重试。 */
  minCount?: number;
  /** 用于落盘的 skill 名（决定 evals/<skill>/ 子目录）。可省略——则不落盘。 */
  skillName?: string;
  /** 评测根目录；与 skillName 配合使用。 */
  evalsRoot?: string;
}

const DEFAULT_MIN_TRIGGER = 5;
const DEFAULT_MIN_OUTPUT = 3;

/**
 * 生成 trigger 评测用例（含正反例）。
 *
 * 落盘文件名：`<evalsRoot>/<skillName>/temp_new_cases.json`
 */
export async function generateTriggerEvals(
  opts: GenerateOptions,
): Promise<EvalCase[]> {
  const minCount = opts.minCount ?? DEFAULT_MIN_TRIGGER;
  let cases = await llmGenTrigger(opts, minCount);
  if (cases.length < minCount) {
    cases = await llmGenTrigger(opts, minCount, /* retry */ true);
  }
  if (cases.length < minCount) {
    throw new InsufficientCasesError(minCount, cases.length, 'trigger');
  }
  if (opts.skillName !== undefined && opts.evalsRoot !== undefined) {
    persistTempCases(
      opts.evalsRoot,
      opts.skillName,
      'temp_new_cases.json',
      cases,
    );
  }
  return cases;
}

/**
 * 生成 output 评测用例（含 assertions）。
 *
 * 落盘文件名：`<evalsRoot>/<skillName>/temp_output_cases.json`
 */
export async function generateOutputEvals(
  opts: GenerateOptions,
): Promise<EvalCase[]> {
  const minCount = opts.minCount ?? DEFAULT_MIN_OUTPUT;
  let cases = await llmGenOutput(opts, minCount);
  if (cases.length < minCount) {
    cases = await llmGenOutput(opts, minCount, /* retry */ true);
  }
  if (cases.length < minCount) {
    throw new InsufficientCasesError(minCount, cases.length, 'output');
  }
  if (opts.skillName !== undefined && opts.evalsRoot !== undefined) {
    persistTempCases(
      opts.evalsRoot,
      opts.skillName,
      'temp_output_cases.json',
      cases,
    );
  }
  return cases;
}

// ---------------- internals ----------------

async function llmGenTrigger(
  opts: GenerateOptions,
  minCount: number,
  retry = false,
): Promise<EvalCase[]> {
  const sys = [
    'You produce JSON arrays of eval cases for testing skill trigger accuracy.',
    'Each case is an object: {"id":"...","query":"...","shouldTrigger":true|false}.',
    'Reply with ONLY a JSON array, no prose, no markdown fence required.',
  ].join('\n');
  const user = [
    `# Task description`,
    opts.task,
    '',
    `# Sample inputs (${opts.sampleInputs.length})`,
    opts.sampleInputs.map((s, i) => `${i + 1}. ${s}`).join('\n'),
    '',
    `# Requirements`,
    `- produce at least ${minCount} cases`,
    `- include both positive (shouldTrigger=true) and negative (shouldTrigger=false) examples`,
    `- queries must be realistic, not paraphrases of each other`,
    retry
      ? `- previous attempt was insufficient; this time produce strictly more than ${minCount} diverse cases.`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  const r = await opts.llm.call({
    system: sys,
    messages: [{ role: 'user', content: user }],
    maxTokens: 2048,
  });
  return parseCases(r.text, TriggerCasesArraySchema);
}

async function llmGenOutput(
  opts: GenerateOptions,
  minCount: number,
  retry = false,
): Promise<EvalCase[]> {
  const sys = [
    'You produce JSON arrays of eval cases for testing skill output quality.',
    'Each case has: {"id":"...","query":"...","assertions":[{"kind":"contains_text","value":"..."}, ...]}.',
    'Allowed assertion kinds: contains_text, not_contains_text, contains_section.',
    'Reply with ONLY a JSON array.',
  ].join('\n');
  const user = [
    `# Task description`,
    opts.task,
    '',
    `# Sample inputs`,
    opts.sampleInputs.join('\n---\n'),
    '',
    `# Requirements`,
    `- produce at least ${minCount} cases`,
    `- each case must include at least 2 assertions covering different success criteria`,
    retry
      ? `- previous attempt was insufficient; produce strictly more than ${minCount} diverse cases.`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  const r = await opts.llm.call({
    system: sys,
    messages: [{ role: 'user', content: user }],
    maxTokens: 2048,
  });
  return parseCases(r.text, OutputCasesArraySchema);
}

function parseCases(
  text: string,
  schema: typeof TriggerCasesArraySchema,
): EvalCase[] {
  const candidates: string[] = [];
  candidates.push(text.trim());

  // 兜底：抠出 ```json ... ``` 内容
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/i;
  const m = fenceRe.exec(text);
  if (m && typeof m[1] === 'string') candidates.push(m[1].trim());

  // 兜底 2：第一个 [ 到最后一个 ]
  const lb = text.indexOf('[');
  const rb = text.lastIndexOf(']');
  if (lb !== -1 && rb > lb) candidates.push(text.slice(lb, rb + 1));

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      const validated = schema.parse(parsed);
      return validated;
    } catch {
      continue;
    }
  }
  throw new EvalGenParseError('no candidate parsed as a valid case array');
}

function persistTempCases(
  evalsRoot: string,
  skillName: string,
  fileName: string,
  cases: EvalCase[],
): void {
  const dir = path.resolve(evalsRoot, skillName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, fileName),
    JSON.stringify(cases, null, 2),
    'utf-8',
  );
}
