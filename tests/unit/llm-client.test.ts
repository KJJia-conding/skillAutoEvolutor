import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AnthropicLike,
  LlmAuthError,
  LlmClient,
  LlmInvalidRequestError,
  LlmRateLimitError,
  LlmTransientError,
} from '../../src/core/llm-client.js';
import type { Config } from '../../src/core/config.js';

function makeCfg(): Config {
  return {
    api: { base_url: '', poll_path: '', update_path: '', timeout_seconds: 30 },
    cron: { schedule: '*/30 * * * *' },
    llm: {
      model: 'claude-opus-4-7',
      max_tokens: 8192,
      isolated_model: 'claude-sonnet-4-6',
      judge_model: 'claude-sonnet-4-6',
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
      backup_dir: '.bk',
      state_dir: '.state',
      evals_root: 'evals',
      runs_root: 'runs',
    },
    orphan: { ttl_seconds: 7200 },
    logging: { level: 'info' },
  } as unknown as Config;
}

function makeMockClient(
  responder: (
    p: Parameters<AnthropicLike['messages']['create']>[0],
  ) => Awaited<ReturnType<AnthropicLike['messages']['create']>>,
): { client: AnthropicLike; create: ReturnType<typeof vi.fn> } {
  const create = vi.fn(async (p: Parameters<AnthropicLike['messages']['create']>[0]) =>
    responder(p),
  );
  return {
    create,
    client: { messages: { create } } as unknown as AnthropicLike,
  };
}

describe('LlmClient — construction', () => {
  beforeEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('throws LlmAuthError when no API key and no client injected', () => {
    expect(() => new LlmClient(makeCfg())).toThrowError(LlmAuthError);
  });

  it('accepts injected client without an API key', () => {
    const { client } = makeMockClient(() => ({
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 2 },
      model: 'm',
      stop_reason: 'end_turn',
    }));
    expect(() => new LlmClient(makeCfg(), { client })).not.toThrow();
  });

  it('accepts opts.apiKey override (no env)', () => {
    expect(
      () => new LlmClient(makeCfg(), { apiKey: 'sk-test' }),
    ).not.toThrow();
  });
});

describe('LlmClient — call / callIsolated', () => {
  it('call uses config.llm.model and accumulates tokens', async () => {
    const { client, create } = makeMockClient(() => ({
      content: [{ type: 'text', text: 'hello' }],
      usage: { input_tokens: 10, output_tokens: 20 },
      model: 'claude-opus-4-7',
      stop_reason: 'end_turn',
    }));
    const llm = new LlmClient(makeCfg(), { client });

    const r = await llm.call({
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(r.text).toBe('hello');
    expect(r.inputTokens).toBe(10);
    expect(r.outputTokens).toBe(20);
    expect(create).toHaveBeenCalledOnce();
    const params = create.mock.calls[0]?.[0] as {
      model: string;
      max_tokens: number;
      system?: string;
      messages: unknown[];
    };
    expect(params.model).toBe('claude-opus-4-7');
    expect(params.max_tokens).toBe(8192);
    expect(params.system).toBe('sys');
    expect(params.messages).toHaveLength(1);

    expect(llm.getTokensUsed()).toBe(30);
  });

  it('multiple calls accumulate token totals', async () => {
    const { client } = makeMockClient(() => ({
      content: [{ type: 'text', text: 'x' }],
      usage: { input_tokens: 5, output_tokens: 7 },
      model: 'm',
      stop_reason: 'end_turn',
    }));
    const llm = new LlmClient(makeCfg(), { client });
    await llm.call({ messages: [{ role: 'user', content: 'a' }] });
    await llm.call({ messages: [{ role: 'user', content: 'b' }] });
    expect(llm.getInputTokens()).toBe(10);
    expect(llm.getOutputTokens()).toBe(14);
    expect(llm.getTokensUsed()).toBe(24);
    llm.resetUsage();
    expect(llm.getTokensUsed()).toBe(0);
  });

  it('callIsolated uses isolated_model and sends one user message only', async () => {
    const { client, create } = makeMockClient(() => ({
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
    }));
    const llm = new LlmClient(makeCfg(), { client });

    await llm.callIsolated({ system: 'audit', user: 'rule the verdict' });

    const params = create.mock.calls[0]?.[0] as {
      model: string;
      messages: { role: string; content: string }[];
    };
    expect(params.model).toBe('claude-sonnet-4-6');
    expect(params.messages).toEqual([{ role: 'user', content: 'rule the verdict' }]);
  });

  it('joins multiple text blocks in response', async () => {
    const { client } = makeMockClient(() => ({
      content: [
        { type: 'text', text: 'foo' },
        { type: 'tool_use', text: 'ignored' },
        { type: 'text', text: 'bar' },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'm',
      stop_reason: 'end_turn',
    }));
    const llm = new LlmClient(makeCfg(), { client });
    const r = await llm.call({ messages: [{ role: 'user', content: 'q' }] });
    expect(r.text).toBe('foobar');
  });
});

describe('LlmClient — error classification', () => {
  function makeErrClient(err: { status?: number; message?: string }): AnthropicLike {
    return {
      messages: {
        create: async () => {
          throw err;
        },
      },
    } as unknown as AnthropicLike;
  }

  it('401 → LlmAuthError', async () => {
    const llm = new LlmClient(makeCfg(), {
      client: makeErrClient({ status: 401, message: 'unauth' }),
    });
    await expect(
      llm.call({ messages: [{ role: 'user', content: 'a' }] }),
    ).rejects.toBeInstanceOf(LlmAuthError);
  });

  it('429 → LlmRateLimitError', async () => {
    const llm = new LlmClient(makeCfg(), {
      client: makeErrClient({ status: 429, message: 'slow down' }),
    });
    await expect(
      llm.call({ messages: [{ role: 'user', content: 'a' }] }),
    ).rejects.toBeInstanceOf(LlmRateLimitError);
  });

  it('500 → LlmTransientError', async () => {
    const llm = new LlmClient(makeCfg(), {
      client: makeErrClient({ status: 503, message: 'oops' }),
    });
    await expect(
      llm.call({ messages: [{ role: 'user', content: 'a' }] }),
    ).rejects.toBeInstanceOf(LlmTransientError);
  });

  it('400 → LlmInvalidRequestError', async () => {
    const llm = new LlmClient(makeCfg(), {
      client: makeErrClient({ status: 400, message: 'bad' }),
    });
    await expect(
      llm.call({ messages: [{ role: 'user', content: 'a' }] }),
    ).rejects.toBeInstanceOf(LlmInvalidRequestError);
  });

  it('network-style error (no status) → LlmTransientError', async () => {
    const llm = new LlmClient(makeCfg(), {
      client: makeErrClient({ message: 'ECONNRESET' }),
    });
    await expect(
      llm.call({ messages: [{ role: 'user', content: 'a' }] }),
    ).rejects.toBeInstanceOf(LlmTransientError);
  });
});

describe('LlmClient — env var auth path', () => {
  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('uses ANTHROPIC_API_KEY env var when present', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-from-env';
    expect(() => new LlmClient(makeCfg())).not.toThrow();
  });
});
