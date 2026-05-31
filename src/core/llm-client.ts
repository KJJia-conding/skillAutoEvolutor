/**
 * LLM Client — Anthropic SDK 封装。
 *
 * 提供两种调用模式：
 *   - call(...)        主调用，使用 config.llm.model（默认 claude-opus-4-7）
 *   - callIsolated()   独立会话，使用 config.llm.isolated_model；不携带历史
 *
 * 错误分类：
 *   - LlmAuthError     缺 API key 或鉴权失败
 *   - LlmRateLimitError 限流（HTTP 429）
 *   - LlmTransientError 网络 / 5xx 临时错误
 *   - LlmInvalidRequestError 4xx 业务错误
 *
 * 用量统计：
 *   - getTokensUsed() / getInputTokens() / getOutputTokens()
 *   - resetUsage()
 *
 * 设计上不做重试，外层调用方自决。SDK 抛出的错误按 status 分类后向上传。
 */
import Anthropic from '@anthropic-ai/sdk';
import type { Config } from './config.js';

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LlmCallOptions {
  /** 系统提示。Anthropic 用 top-level system 字段。 */
  system?: string;
  /** 对话消息序列。 */
  messages: LlmMessage[];
  /** 覆盖 model；默认走 config.llm.model。 */
  model?: string;
  /** 覆盖 max_tokens；默认走 config.llm.max_tokens。 */
  maxTokens?: number;
  /** 覆盖 temperature。 */
  temperature?: number;
}

export interface LlmCallResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
  stopReason: string | null;
}

export class LlmAuthError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'LlmAuthError';
  }
}
export class LlmRateLimitError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'LlmRateLimitError';
  }
}
export class LlmTransientError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'LlmTransientError';
  }
}
export class LlmInvalidRequestError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'LlmInvalidRequestError';
  }
}

/** 极简 SDK 形态接口，便于测试时注入 mock。 */
export interface AnthropicLike {
  messages: {
    create(params: {
      model: string;
      max_tokens: number;
      system?: string;
      messages: { role: 'user' | 'assistant'; content: string }[];
      temperature?: number;
    }): Promise<{
      content: Array<{ type: string; text?: string }>;
      usage: { input_tokens: number; output_tokens: number };
      model: string;
      stop_reason: string | null;
    }>;
  };
}

export class LlmClient {
  private readonly config: Config;
  private readonly client: AnthropicLike;
  private inputTokens = 0;
  private outputTokens = 0;

  constructor(config: Config, opts?: { client?: AnthropicLike; apiKey?: string }) {
    this.config = config;
    if (opts?.client !== undefined) {
      this.client = opts.client;
      return;
    }
    const apiKey = opts?.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (apiKey === undefined || apiKey.length === 0) {
      throw new LlmAuthError(
        'missing ANTHROPIC_API_KEY (set env var or pass opts.apiKey / opts.client)',
      );
    }
    this.client = new Anthropic({ apiKey }) as unknown as AnthropicLike;
  }

  /** 主调用 — 使用 config.llm.model。 */
  async call(opts: LlmCallOptions): Promise<LlmCallResult> {
    return this.invoke({
      ...opts,
      model: opts.model ?? this.config.llm.model,
    });
  }

  /**
   * 独立会话调用 — 强制使用 config.llm.isolated_model；
   * **不接收 history，只接收一次性 user + 可选 system**。
   *
   * 用于审计 / grader / 任何"必须独立判断"的场景。
   */
  async callIsolated(opts: {
    system?: string;
    user: string;
    maxTokens?: number;
    temperature?: number;
  }): Promise<LlmCallResult> {
    return this.invoke({
      system: opts.system,
      messages: [{ role: 'user', content: opts.user }],
      model: this.config.llm.isolated_model,
      maxTokens: opts.maxTokens,
      temperature: opts.temperature,
    });
  }

  private async invoke(opts: LlmCallOptions): Promise<LlmCallResult> {
    const params: Parameters<AnthropicLike['messages']['create']>[0] = {
      model: opts.model ?? this.config.llm.model,
      max_tokens: opts.maxTokens ?? this.config.llm.max_tokens,
      messages: opts.messages,
    };
    if (opts.system !== undefined) params.system = opts.system;
    if (opts.temperature !== undefined) params.temperature = opts.temperature;

    const resp = await callWithRetry(() => this.client.messages.create(params));

    const text = resp.content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('');

    this.inputTokens += resp.usage.input_tokens;
    this.outputTokens += resp.usage.output_tokens;

    return {
      text,
      inputTokens: resp.usage.input_tokens,
      outputTokens: resp.usage.output_tokens,
      model: resp.model,
      stopReason: resp.stop_reason,
    };
  }

  // ------- 用量 -------
  getTokensUsed(): number {
    return this.inputTokens + this.outputTokens;
  }
  getInputTokens(): number {
    return this.inputTokens;
  }
  getOutputTokens(): number {
    return this.outputTokens;
  }
  resetUsage(): void {
    this.inputTokens = 0;
    this.outputTokens = 0;
  }
}

/**
 * 对瞬态错误（429 rate-limit / 5xx / 网络）做有限指数退避重试。
 * 不重试鉴权错误（401/403）和 4xx 业务错误。
 *
 * 默认：最多 3 次（首次 + 2 次重试），延迟 500ms / 2000ms（带 ±25% jitter）。
 * 通过 SKILL_EVOL_LLM_RETRY=0 关闭重试以保留旧行为。
 * 测试可调用 _setLlmRetry 在 runtime 改这两个常量。
 */
let llmRetryMax = (() => {
  const env = process.env.SKILL_EVOL_LLM_RETRY;
  if (env === undefined) return 2;
  const n = Number.parseInt(env, 10);
  return Number.isFinite(n) && n >= 0 ? n : 2;
})();
let llmRetryBaseMs = 500;

/** 仅测试用：覆盖重试参数。 */
export function _setLlmRetry(opts: { max?: number; baseMs?: number }): void {
  if (typeof opts.max === 'number') llmRetryMax = opts.max;
  if (typeof opts.baseMs === 'number') llmRetryBaseMs = opts.baseMs;
}

async function callWithRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt <= llmRetryMax; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      const classified = classifyError(err);
      lastErr = classified;
      if (
        !(classified instanceof LlmRateLimitError) &&
        !(classified instanceof LlmTransientError)
      ) {
        throw classified;
      }
      if (attempt < llmRetryMax) {
        const backoff = llmRetryBaseMs * Math.pow(4, attempt);
        const jitter = backoff * 0.25 * (Math.random() * 2 - 1);
        await sleep(Math.max(0, Math.floor(backoff + jitter)));
        continue;
      }
    }
  }
  throw lastErr ?? new LlmTransientError('Anthropic call failed: unknown');
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

/** 把 SDK 抛出的错误按 status / 类型分到对应的应用层错误类。 */
function classifyError(err: unknown): Error {
  const e = err as {
    status?: number;
    message?: string;
    name?: string;
    code?: string;
  };
  const msg = e.message ?? String(err);

  if (e.status === 401 || e.status === 403) {
    return new LlmAuthError(`Anthropic auth error: ${msg}`);
  }
  if (e.status === 429) {
    return new LlmRateLimitError(`Anthropic rate-limited: ${msg}`);
  }
  if (typeof e.status === 'number' && e.status >= 500 && e.status < 600) {
    return new LlmTransientError(`Anthropic server error ${e.status}: ${msg}`);
  }
  if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
    return new LlmInvalidRequestError(
      `Anthropic invalid request ${e.status}: ${msg}`,
    );
  }
  // 网络层 / 未知：算 transient。
  return new LlmTransientError(`Anthropic call failed: ${msg}`);
}
