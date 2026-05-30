/**
 * Strategy Generator — 多样化策略生成（论文 §3.2.1）。
 *
 * 责任：基于 task / currentSkill / prevTraces 让 LLM 出 K 条策略，每条沿
 * (approach × toolPreference × abstractionLevel × focusArea) 四轴差异化。
 *
 * 多样性检查：任意两条策略不能在所有四轴上完全相同；不满足重试一次，再不行抛
 * DiversityError。
 *
 * 启动场景：
 *   - currentSkill === null（R=0 引导）：策略本身即作为子 Agent 行动指南
 *   - r > 0（已有 skill）：策略需"压力测试"当前 skill，prompt 注入 prevTraces 摘要
 *
 * 参考 music-skills-eval_new/automation/strategy_generator.py。
 */
import { z } from 'zod';
import { StrategySchema, type Strategy, type Trace } from '../types/trial.js';
import type { LlmClient } from '../core/llm-client.js';
import type { TaskContext } from '../types/skill.js';
import type { Skill } from '../types/skill.js';

export class DiversityError extends Error {
  constructor(reason: string) {
    super(`strategy diversity check failed: ${reason}`);
    this.name = 'DiversityError';
  }
}

export class StrategyParseError extends Error {
  constructor(detail: string) {
    super(`failed to parse strategy list from LLM: ${detail}`);
    this.name = 'StrategyParseError';
  }
}

export interface GenerateStrategiesOptions {
  task: TaskContext;
  currentSkill: Skill | null;
  prevTraces?: Array<{ trace: Trace; passed: boolean }>;
  K: number;
  llm: LlmClient;
}

const StrategyArraySchema = z.array(StrategySchema).min(1);

export async function generate(opts: GenerateStrategiesOptions): Promise<Strategy[]> {
  let strategies = await llmGenerate(opts, /* retry */ false);
  let diversity = checkDiversity(strategies);
  if (!diversity.ok) {
    strategies = await llmGenerate(opts, /* retry */ true);
    diversity = checkDiversity(strategies);
    if (!diversity.ok) throw new DiversityError(diversity.reason);
  }
  if (strategies.length < opts.K) {
    throw new StrategyParseError(
      `expected ≥${opts.K} strategies, got ${strategies.length}`,
    );
  }
  return strategies.slice(0, opts.K);
}

async function llmGenerate(
  opts: GenerateStrategiesOptions,
  retry: boolean,
): Promise<Strategy[]> {
  const sys = [
    'You design diverse skill-execution strategies.',
    'Output ONLY a JSON array of objects with shape:',
    '  {"id":"s-1","approach":"...","toolPreference":"...","abstractionLevel":"...","focusArea":"..."}',
    'Hard rules:',
    '- exactly K=' + String(opts.K) + ' strategies',
    '- any two strategies must differ on at least one axis',
    '- at least ONE axis value must be derived from the live task at runtime, not pre-baked',
    retry
      ? '- previous attempt was insufficiently diverse; force more variety this time'
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const user = buildUserPrompt(opts);
  const r = await opts.llm.call({
    system: sys,
    messages: [{ role: 'user', content: user }],
    maxTokens: 2048,
  });
  return parseStrategies(r.text);
}

function buildUserPrompt(opts: GenerateStrategiesOptions): string {
  const parts: string[] = [];
  parts.push(`# Task`);
  parts.push(`- name: ${opts.task.skillName}`);
  parts.push(`- changeType: ${opts.task.changeType}`);
  parts.push(`- instruction: ${opts.task.instruction}`);
  if (opts.currentSkill === null) {
    parts.push('');
    parts.push(`# Mode: BOOTSTRAP (R=0)`);
    parts.push(
      'There is no existing skill. Each strategy IS the agent\'s operating playbook for the trial.',
    );
  } else {
    parts.push('');
    parts.push(`# Current skill (truncated body)`);
    parts.push(opts.currentSkill.body.slice(0, 2000));
  }
  if (opts.prevTraces && opts.prevTraces.length > 0) {
    parts.push('');
    parts.push(`# Previous round traces (${opts.prevTraces.length})`);
    opts.prevTraces.slice(0, 8).forEach((t, i) => {
      parts.push(
        `- trace ${i + 1}: passed=${t.passed} turns=${t.trace.turns} tools=${t.trace.toolCalls.length}`,
      );
    });
    parts.push(
      '\nNew strategies must STRESS-TEST the current skill, hitting modes the prior round missed.',
    );
  }
  parts.push('');
  parts.push(`Produce K=${opts.K} strategies as a JSON array.`);
  return parts.join('\n');
}

function parseStrategies(text: string): Strategy[] {
  const candidates = [text.trim()];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence && typeof fence[1] === 'string') candidates.push(fence[1].trim());
  const lb = text.indexOf('[');
  const rb = text.lastIndexOf(']');
  if (lb !== -1 && rb > lb) candidates.push(text.slice(lb, rb + 1));

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      return StrategyArraySchema.parse(parsed);
    } catch {
      continue;
    }
  }
  throw new StrategyParseError('no candidate parsed as a Strategy[]');
}

/**
 * 检查策略多样性：任意两条不能在四轴上完全相同。
 * 同时禁止 id 重复。
 */
export function checkDiversity(
  strategies: Strategy[],
): { ok: true } | { ok: false; reason: string } {
  const seenIds = new Set<string>();
  for (const s of strategies) {
    if (seenIds.has(s.id)) {
      return { ok: false, reason: `duplicate strategy id: ${s.id}` };
    }
    seenIds.add(s.id);
  }
  for (let i = 0; i < strategies.length; i++) {
    for (let j = i + 1; j < strategies.length; j++) {
      const a = strategies[i] as Strategy;
      const b = strategies[j] as Strategy;
      if (
        a.approach === b.approach &&
        a.toolPreference === b.toolPreference &&
        a.abstractionLevel === b.abstractionLevel &&
        a.focusArea === b.focusArea
      ) {
        return {
          ok: false,
          reason: `strategies ${a.id} and ${b.id} are identical on all four axes`,
        };
      }
    }
  }
  return { ok: true };
}
