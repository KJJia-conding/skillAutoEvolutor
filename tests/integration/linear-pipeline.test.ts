import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pino from 'pino';
import { runLinear } from '../../src/pipelines/linear.js';
import type { Config } from '../../src/core/config.js';
import type { ChangeRequest } from '../../src/types/change-request.js';
import type { IClaudeCli } from '../../src/core/claude-cli.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { Publisher } from '../../src/publishers/publisher.js';
import type { EvalCase } from '../../src/types/version.js';

let root: string;
let cfg: Config;
let skillDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'linear-pipe-'));
  cfg = {
    paths: {
      backup_dir: path.join(root, 'backup'),
      state_dir: path.join(root, 'state'),
      evals_root: path.join(root, 'evals'),
      runs_root: path.join(root, 'runs'),
    },
    llm: {
      model: 'm',
      max_tokens: 8192,
      isolated_model: 'm',
      judge_model: 'm',
    },
    quality_gate: {
      pass_rates: { new_case: 0.85, regression: 0.9, delta: 0.1 },
      max_retries: 2,
    },
    iteration: {
      rounds: 2,
      explore_width: 4,
      max_audit_retries: 2,
      round_timeout: 60_000,
      pipeline_timeout: 60_000,
      simple_types: [],
      iterative_types: [],
      audit_checks: { enable_check_8: true, enable_check_9: true },
    },
    api: { base_url: '', poll_path: '', update_path: '', timeout_seconds: 30 },
    cron: { schedule: '*/30 * * * *' },
    webhook: { url: '' },
    orphan: { ttl_seconds: 7200 },
    logging: { level: 'silent' },
  } as unknown as Config;

  skillDir = path.join(root, 'skill-x');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: skill-x',
      'description: original',
      '---',
      '',
      '# T',
      '',
      '## Section A',
      '',
      'a',
      '',
      '## Section B',
      '',
      'b',
      '',
    ].join('\n'),
    'utf-8',
  );
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const CR: ChangeRequest = {
  id: 'cr-l-1',
  skill: 'skill-x',
  intent: 'tighten',
  change_type: 'fix_output',
  target_files: ['SKILL.md'],
  sample_inputs: ['s1'],
};

function logger() {
  return pino({ level: 'silent' });
}

function makeStubModifierLlm(text: string): LlmClient {
  return {
    call: vi.fn(async () => ({
      text,
      inputTokens: 1,
      outputTokens: 1,
      model: 'm',
      stopReason: 'end_turn',
    })),
    callIsolated: vi.fn(async (opts: { user: string }) => {
      // grader: 当 user prompt 含 GOOD output present → PASS，否则 FAIL
      const verdict = opts.user.includes('GOOD output present') ? 'PASS' : 'FAIL';
      return {
        text: verdict,
        inputTokens: 1,
        outputTokens: 1,
        model: 'sonnet',
        stopReason: 'end_turn',
      };
    }),
  } as unknown as LlmClient;
}

function revisedSkillMd(): string {
  return [
    '```markdown',
    '---',
    'name: skill-x',
    'description: revised',
    '---',
    '',
    '# T',
    '',
    '## Section A',
    '',
    'a refined',
    '',
    '## Section B',
    '',
    'b',
    '',
    '```',
  ].join('\n');
}

function passingCli(triggered: boolean): IClaudeCli {
  return {
    async run(opts) {
      const withSkill = opts.skillDir !== undefined;
      return {
        triggered: withSkill && triggered,
        events: [],
        text: withSkill ? 'GOOD output present' : 'mediocre',
        exitCode: 0,
        wallClockSeconds: 0.01,
        timedOut: false,
      };
    },
  };
}

function failingCli(): IClaudeCli {
  return {
    async run() {
      return {
        triggered: false,
        events: [],
        text: '',
        exitCode: 0,
        wallClockSeconds: 0.01,
        timedOut: false,
      };
    },
  };
}

class CapturePublisher implements Publisher {
  published = 0;
  async publish(): Promise<void> {
    this.published++;
  }
}

class FailingPublisher implements Publisher {
  async publish(): Promise<void> {
    throw new Error('git push failed');
  }
}

const NEW_CASES: EvalCase[] = [
  { id: 'n1', query: 'q1', shouldTrigger: true },
];
const REG_CASES: EvalCase[] = [
  { id: 'r1', query: 'q1', assertions: [{ kind: 'contains_text', value: 'GOOD' }] },
];

describe('linear pipeline — happy path', () => {
  it('one-shot pass: state→completed, publisher invoked', async () => {
    const llm = makeStubModifierLlm(revisedSkillMd());
    const publisher = new CapturePublisher();
    const r = await runLinear({
      cr: CR,
      skillDir,
      projectRoot: root,
      config: cfg,
      logger: logger(),
      deps: {
        cli: passingCli(true),
        llm,
        publisher,
        loadEvalCases: async () => ({
          newCases: NEW_CASES,
          regressionCases: REG_CASES,
        }),
      },
    });
    expect(r.finalState.status).toBe('completed');
    expect(publisher.published).toBe(1);
    expect(fs.existsSync(path.join(cfg.paths.runs_root, 'cr-l-1', 'REPORT.md'))).toBe(true);
  });
});

describe('linear pipeline — failure → retry → rollback', () => {
  it('three failures (retry budget exhausted) → rollback + failed', async () => {
    const llm = makeStubModifierLlm(revisedSkillMd());
    const publisher = new CapturePublisher();
    const r = await runLinear({
      cr: CR,
      skillDir,
      projectRoot: root,
      config: { ...cfg, quality_gate: { ...cfg.quality_gate, max_retries: 1 } },
      logger: logger(),
      deps: {
        cli: failingCli(),
        llm,
        publisher,
        loadEvalCases: async () => ({
          newCases: NEW_CASES,
          regressionCases: REG_CASES,
        }),
      },
    });
    expect(r.finalState.status).toBe('failed');
    expect(publisher.published).toBe(0);
    // .rolled_back marker should exist under backup dir
    expect(
      fs.existsSync(path.join(cfg.paths.backup_dir, 'cr-l-1', '.rolled_back')),
    ).toBe(true);
    // failureHistory accumulated multiple entries
    expect(r.finalState.failureHistory.length).toBeGreaterThan(0);
  });
});

describe('linear pipeline — publish_failed (no rollback)', () => {
  it('eval passes but publisher throws → push_failed, skill kept', async () => {
    const llm = makeStubModifierLlm(revisedSkillMd());
    const publisher = new FailingPublisher();
    const r = await runLinear({
      cr: CR,
      skillDir,
      projectRoot: root,
      config: cfg,
      logger: logger(),
      deps: {
        cli: passingCli(true),
        llm,
        publisher,
        loadEvalCases: async () => ({
          newCases: NEW_CASES,
          regressionCases: REG_CASES,
        }),
      },
    });
    expect(r.finalState.status).toBe('push_failed');
    expect(
      fs.existsSync(path.join(cfg.paths.backup_dir, 'cr-l-1', '.rolled_back')),
    ).toBe(false);
  });
});
