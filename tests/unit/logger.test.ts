import { describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import { createLogger, withPhase } from '../../src/core/logger.js';
import type { Config } from '../../src/core/config.js';

/** 内存 stream：把 pino 写入的每行收集成 string 数组。 */
function makeSink(): { sink: Writable; lines: () => string[] } {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  return {
    sink,
    lines: () =>
      Buffer.concat(chunks)
        .toString('utf-8')
        .split('\n')
        .filter((l) => l.length > 0),
  };
}

const cfg: Pick<Config, 'logging'> = { logging: { level: 'info' } };

describe('logger', () => {
  it('emits one JSON line per log call', () => {
    const { sink, lines } = makeSink();
    const log = createLogger(cfg, sink);
    log.info('hello');
    log.warn({ k: 'v' }, 'with-object');
    const out = lines();
    expect(out).toHaveLength(2);
    for (const line of out) {
      const parsed = JSON.parse(line);
      expect(parsed).toHaveProperty('level');
      expect(parsed).toHaveProperty('time');
      expect(parsed).toHaveProperty('msg');
    }
  });

  it('child logger injects phase / runId / crId', () => {
    const { sink, lines } = makeSink();
    const log = createLogger(cfg, sink);
    const child = withPhase(log, {
      phase: 'iterate',
      runId: 'r-1',
      crId: 'cr-1',
    });
    child.info('phase msg');
    const parsed = JSON.parse(lines()[0] ?? '{}');
    expect(parsed.phase).toBe('iterate');
    expect(parsed.runId).toBe('r-1');
    expect(parsed.crId).toBe('cr-1');
    expect(parsed.msg).toBe('phase msg');
  });

  it('respects configured level (debug suppressed at info)', () => {
    const { sink, lines } = makeSink();
    const log = createLogger(cfg, sink);
    log.debug('hidden');
    log.info('visible');
    expect(lines()).toHaveLength(1);
  });

  it('debug visible when level=debug', () => {
    const { sink, lines } = makeSink();
    const log = createLogger({ logging: { level: 'debug' } }, sink);
    log.debug('shown');
    log.info('shown too');
    expect(lines()).toHaveLength(2);
  });

  it('records durationMs as a structured field', () => {
    const { sink, lines } = makeSink();
    const log = createLogger(cfg, sink);
    log.info({ durationMs: 12 }, 'phase done');
    const parsed = JSON.parse(lines()[0] ?? '{}');
    expect(parsed.durationMs).toBe(12);
    expect(parsed.msg).toBe('phase done');
  });

  it('time field is ISO 8601 string', () => {
    const { sink, lines } = makeSink();
    const log = createLogger(cfg, sink);
    log.info('iso time');
    const parsed = JSON.parse(lines()[0] ?? '{}');
    expect(typeof parsed.time).toBe('string');
    expect(parsed.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
