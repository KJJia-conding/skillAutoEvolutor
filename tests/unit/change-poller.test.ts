import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import {
  HttpChangePoller,
  NoopChangePoller,
} from '../../src/transports/change-poller.js';
import type { Config } from '../../src/core/config.js';

const baseCfg = (override: Partial<Config['api']> = {}): Config =>
  ({
    api: {
      base_url: '',
      poll_path: '/poll',
      update_path: '/cr/{id}',
      timeout_seconds: 5,
      ...override,
    },
  }) as unknown as Config;

const validCr = {
  id: 'cr-1',
  skill: 'sk',
  intent: 'i',
  change_type: 'enhance_rule',
  target_files: [],
  sample_inputs: [],
};

function fakeFetch(impl: (url: string, init?: { method?: string }) => unknown) {
  return vi.fn(async (url: string, init?: { method?: string }) => {
    const r = await impl(url, init);
    return r as { ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> };
  });
}

describe('change-poller — NoopChangePoller', () => {
  it('poll always returns null', async () => {
    expect(await new NoopChangePoller().poll()).toBeNull();
    await new NoopChangePoller().writeBack();
  });
});

describe('change-poller — HttpChangePoller', () => {
  const log = pino({ level: 'silent' });

  it('returns null when base_url empty', async () => {
    const p = new HttpChangePoller(baseCfg(), log);
    expect(await p.poll()).toBeNull();
  });

  it('parses single-object response', async () => {
    const f = fakeFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => validCr,
      text: async () => '',
    }));
    const p = new HttpChangePoller(baseCfg({ base_url: 'https://x' }), log, f);
    const r = await p.poll();
    expect(r?.id).toBe('cr-1');
    expect(f).toHaveBeenCalledWith('https://x/poll', { method: 'GET' });
  });

  it('parses array response (takes first)', async () => {
    const f = fakeFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => [validCr, { ...validCr, id: 'cr-2' }],
      text: async () => '',
    }));
    const p = new HttpChangePoller(baseCfg({ base_url: 'https://x' }), log, f);
    expect((await p.poll())?.id).toBe('cr-1');
  });

  it('returns null on empty array', async () => {
    const f = fakeFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => [],
      text: async () => '',
    }));
    const p = new HttpChangePoller(baseCfg({ base_url: 'https://x' }), log, f);
    expect(await p.poll()).toBeNull();
  });

  it('returns null on non-OK status (warn but no throw)', async () => {
    const f = fakeFetch(async () => ({
      ok: false,
      status: 500,
      json: async () => null,
      text: async () => 'error',
    }));
    const p = new HttpChangePoller(baseCfg({ base_url: 'https://x' }), log, f);
    expect(await p.poll()).toBeNull();
  });

  it('returns null on fetch throw (warn but no throw)', async () => {
    const f = fakeFetch(async () => {
      throw new Error('econnrefused');
    });
    const p = new HttpChangePoller(baseCfg({ base_url: 'https://x' }), log, f);
    expect(await p.poll()).toBeNull();
  });

  it('writeBack sends PATCH with id substituted', async () => {
    const f = fakeFetch(async (_url, init) => {
      expect(init?.method).toBe('PATCH');
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '',
      };
    });
    const p = new HttpChangePoller(baseCfg({ base_url: 'https://x' }), log, f);
    await p.writeBack('cr-special/id', 'completed');
    expect(f).toHaveBeenCalledWith(
      'https://x/cr/cr-special%2Fid',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ status: 'completed' }),
      }),
    );
  });

  it('writeBack swallows errors (does not throw)', async () => {
    const f = fakeFetch(async () => {
      throw new Error('boom');
    });
    const p = new HttpChangePoller(baseCfg({ base_url: 'https://x' }), log, f);
    await expect(p.writeBack('cr-1', 'completed')).resolves.toBeUndefined();
  });
});
