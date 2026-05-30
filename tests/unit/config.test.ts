import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ConfigSchema,
  DEFAULT_CONFIG_PATH,
  _internals,
  loadConfig,
} from '../../src/core/config.js';

const { applyEnvOverrides, parseEnvKey, coerceEnvValue } = _internals;

describe('config — defaults file is loadable', () => {
  it('loads config/default.yaml and passes schema', () => {
    expect(fs.existsSync(DEFAULT_CONFIG_PATH)).toBe(true);
    const c = loadConfig();
    expect(c.iteration.rounds).toBe(2);
    expect(c.iteration.explore_width).toBe(4);
    expect(c.iteration.max_audit_retries).toBe(2);
    expect(c.quality_gate.pass_rates.new_case).toBe(0.85);
    expect(c.quality_gate.pass_rates.regression).toBe(0.9);
    expect(c.quality_gate.pass_rates.delta).toBeCloseTo(0.1);
    expect(c.llm.model).toBe('claude-opus-4-7');
    expect(c.llm.isolated_model).toBe('claude-sonnet-4-6');
    expect(c.iteration.simple_types).toContain('fix_output');
    expect(c.iteration.iterative_types).toContain('add_rule');
    expect(c.orphan.ttl_seconds).toBe(7200);
    expect(c.logging.level).toBe('info');
  });
});

describe('config — env override helpers', () => {
  it('parseEnvKey only matches SKILL_EVOL_ prefix', () => {
    expect(parseEnvKey('SKILL_EVOL_ITERATION__ROUNDS')).toEqual([
      'iteration',
      'rounds',
    ]);
    expect(parseEnvKey('PATH')).toBeNull();
    expect(parseEnvKey('SKILL_EVOL_')).toBeNull();
  });

  it('coerceEnvValue infers number / boolean / string', () => {
    expect(coerceEnvValue('3', 0)).toBe(3);
    expect(coerceEnvValue('not-a-number', 0)).toBe('not-a-number');
    expect(coerceEnvValue('true', false)).toBe(true);
    expect(coerceEnvValue('false', true)).toBe(false);
    expect(coerceEnvValue('hello', 'world')).toBe('hello');
  });

  it('coerceEnvValue with undefined target uses literal heuristics', () => {
    expect(coerceEnvValue('true', undefined)).toBe(true);
    expect(coerceEnvValue('false', undefined)).toBe(false);
    expect(coerceEnvValue('42', undefined)).toBe(42);
    expect(coerceEnvValue('3.14', undefined)).toBe(3.14);
    expect(coerceEnvValue('hello', undefined)).toBe('hello');
  });

  it('applyEnvOverrides writes nested numeric value', () => {
    const base = {
      iteration: { rounds: 2, explore_width: 4 },
    };
    const out = applyEnvOverrides(base, {
      SKILL_EVOL_ITERATION__ROUNDS: '5',
    } as NodeJS.ProcessEnv);
    expect((out.iteration as { rounds: number }).rounds).toBe(5);
    // 未被覆盖的 sibling 保留
    expect((out.iteration as { explore_width: number }).explore_width).toBe(4);
    // 不污染原对象
    expect((base.iteration as { rounds: number }).rounds).toBe(2);
  });
});

describe('config — env override end to end', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(
      os.tmpdir(),
      `skill-evol-config-${Date.now()}-${Math.random().toString(16).slice(2)}.yaml`,
    );
    fs.writeFileSync(
      tmpFile,
      [
        'llm:',
        '  model: claude-opus-4-7',
        'iteration:',
        '  rounds: 2',
        '  explore_width: 4',
      ].join('\n'),
      'utf-8',
    );
  });

  afterEach(() => {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    delete process.env.SKILL_EVOL_ITERATION__ROUNDS;
    delete process.env.SKILL_EVOL_LLM__MODEL;
    delete process.env.SKILL_EVOL_ITERATION__AUDIT_CHECKS__ENABLE_CHECK_8;
  });

  it('SKILL_EVOL_ITERATION__ROUNDS=3 overrides yaml value', () => {
    process.env.SKILL_EVOL_ITERATION__ROUNDS = '3';
    const c = loadConfig(tmpFile);
    expect(c.iteration.rounds).toBe(3);
  });

  it('SKILL_EVOL_LLM__MODEL overrides string field', () => {
    process.env.SKILL_EVOL_LLM__MODEL = 'claude-opus-4-9';
    const c = loadConfig(tmpFile);
    expect(c.llm.model).toBe('claude-opus-4-9');
  });

  it('boolean override flips audit_checks flag', () => {
    process.env.SKILL_EVOL_ITERATION__AUDIT_CHECKS__ENABLE_CHECK_8 = 'false';
    const c = loadConfig(tmpFile);
    expect(c.iteration.audit_checks.enable_check_8).toBe(false);
  });
});

describe('config — error paths', () => {
  it('throws on missing file', () => {
    expect(() => loadConfig('/__definitely-not-exists__.yaml')).toThrow(
      /config file not found/,
    );
  });

  it('rejects yaml whose root is not a mapping', () => {
    const f = path.join(os.tmpdir(), `bad-${Date.now()}.yaml`);
    fs.writeFileSync(f, '- a\n- b\n', 'utf-8');
    try {
      expect(() => loadConfig(f)).toThrow(/YAML mapping/);
    } finally {
      fs.unlinkSync(f);
    }
  });

  it('rejects out-of-range pass_rate values via schema', () => {
    expect(() =>
      ConfigSchema.parse({
        quality_gate: { pass_rates: { new_case: 1.2 } },
      }),
    ).toThrow();
  });
});
