import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pino from 'pino';
import {
  routeByChangeType,
  runOnce,
  runBootstrap,
} from '../../src/pipelines/orchestrator.js';
import { NoopChangePoller } from '../../src/transports/change-poller.js';
import type { Config } from '../../src/core/config.js';
import type { ChangeRequest } from '../../src/types/change-request.js';
import type { IClaudeCli } from '../../src/core/claude-cli.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { Publisher } from '../../src/publishers/publisher.js';
import type { ChangePoller } from '../../src/transports/change-poller.js';
import type { Strategy } from '../../src/types/trial.js';

let root: string;
let cfg: Config;
let skillDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-'));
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
      isolated_model: 'sonnet',
      judge_model: 'sonnet',
    },
    quality_gate: {
      pass_rates: { new_case: 0, regression: 0, delta: 0 },
      max_retries: 1,
    },
    iteration: {
      rounds: 1,
      explore_width: 2,
      max_audit_retries: 1,
      round_timeout: 60,
      pipeline_timeout: 60,
      simple_types: ['fix_output', 'adjust_trigger'],
      iterative_types: ['enhance_rule', 'add_rule'],
      audit_checks: { enable_check_8: false, enable_check_9: false },
    },
    api: {
      base_url: '',
      poll_path: '/p',
      update_path: '/u/{id}',
      timeout_seconds: 5,
    },
    cron: { schedule: '*/30 * * * *' },
    webhook: { url: '' },
    orphan: { ttl_seconds: 7200 },
    logging: { level: 'silent' },
  } as unknown as Config;

  skillDir = path.join(root, 'skill-x');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: skill-x\ndescription: d\n---\n\n# T\n\n## Section A\n\na\n\n## Section B\n\nb\n',
    'utf-8',
  );
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('orchestrator — routeByChangeType', () => {
  it('routes simple types to linear', () => {
    expect(routeByChangeType('fix_output', cfg)).toBe('linear');
    expect(routeByChangeType('adjust_trigger', cfg)).toBe('linear');
  });
  it('routes enhance/add to iterative', () => {
    expect(routeByChangeType('enhance_rule', cfg)).toBe('iterative');
    expect(routeByChangeType('add_rule', cfg)).toBe('iterative');
  });
});

// ----- helpers ------

function strats(n: number): Strategy[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `s-${i}`,
    approach: `a-${i}`,
    toolPreference: 'r',
    abstractionLevel: 'l',
    focusArea: `f-${i}`,
  }));
}

function makeFlexibleLlm(K: number, patcherText: string): LlmClient {
  return {
    call: vi.fn(async (params: { system?: string }) => {
      const sys = params.system ?? '';
      let text = '';
      if (sys.includes('design diverse skill-execution strategies')) {
        text = JSON.stringify(strats(K));
      } else if (sys.includes('trace analyst')) {
        text = JSON.stringify({
          missingGuidance: ['x'],
          misleadingGuidance: [],
          uncoveredPatterns: [],
          reusableCode: [],
          sourceTraceIds: [],
        });
      } else if (sys.includes('skill patcher') || sys.includes('skill maintainer')) {
        text = patcherText;
      }
      return {
        text,
        inputTokens: 1,
        outputTokens: 1,
        model: 'm',
        stopReason: 'end_turn',
      };
    }),
    callIsolated: vi.fn(async () => ({
      text: JSON.stringify({ passed: true }),
      inputTokens: 1,
      outputTokens: 1,
      model: 'sonnet',
      stopReason: 'end_turn',
    })),
    getTokensUsed: () => 100,
  } as unknown as LlmClient;
}

const REVISED = [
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
  '## Section C',
  '',
  'c',
  '',
  '```',
].join('\n');

const passingCli: IClaudeCli = {
  async run(opts) {
    return {
      triggered: true,
      events: [{ type: 'message_start' }],
      text:
        'a long enough good output '.repeat(20) + (opts.skillDir ?? ''),
      exitCode: 0,
      wallClockSeconds: 0.05,
      timedOut: false,
    };
  },
};

class CapturePublisher implements Publisher {
  published = 0;
  async publish() {
    this.published++;
  }
}

class StubPoller implements ChangePoller {
  private once = false;
  writes: { crId: string; status: string }[] = [];
  constructor(private readonly cr: ChangeRequest | null) {}
  async poll(): Promise<ChangeRequest | null> {
    if (this.once) return null;
    this.once = true;
    return this.cr;
  }
  async writeBack(crId: string, status: string): Promise<void> {
    this.writes.push({ crId, status });
  }
}

describe('orchestrator — runOnce', () => {
  it('returns kind=none when poller has no CR and no orphans', async () => {
    const r = await runOnce({
      config: cfg,
      logger: pino({ level: 'silent' }),
      projectRoot: root,
      deps: {
        poller: new NoopChangePoller(),
        linearDeps: {
          cli: passingCli,
          llm: makeFlexibleLlm(2, REVISED),
          publisher: new CapturePublisher(),
        },
        iterativeDeps: {
          cli: passingCli,
          llm: makeFlexibleLlm(2, REVISED),
          publisher: new CapturePublisher(),
        },
      },
    });
    expect(r.kind).toBe('none');
  });

  it('routes fix_output CR to linear and writes back final status', async () => {
    const cr: ChangeRequest = {
      id: 'cr-fix',
      skill: 'skill-x',
      intent: 'fix output',
      change_type: 'fix_output',
      target_files: ['SKILL.md'],
      sample_inputs: [],
    };
    const poller = new StubPoller(cr);
    const publisher = new CapturePublisher();
    const r = await runOnce({
      config: cfg,
      logger: pino({ level: 'silent' }),
      projectRoot: root,
      deps: {
        poller,
        resolveSkillDir: () => skillDir,
        linearDeps: {
          cli: passingCli,
          llm: makeFlexibleLlm(2, REVISED),
          publisher,
          loadEvalCases: async () => ({ newCases: [], regressionCases: [] }),
        },
        iterativeDeps: {
          cli: passingCli,
          llm: makeFlexibleLlm(2, REVISED),
          publisher,
        },
      },
    });
    expect(r.kind).toBe('linear');
    if (r.kind === 'linear') expect(r.crId).toBe('cr-fix');
    expect(poller.writes).toHaveLength(1);
    expect(['completed', 'failed', 'push_failed']).toContain(poller.writes[0]?.status);
  });

  it('routes enhance_rule CR to iterative and writes back', async () => {
    const cr: ChangeRequest = {
      id: 'cr-enh',
      skill: 'skill-x',
      intent: 'enhance rule',
      change_type: 'enhance_rule',
      target_files: ['SKILL.md'],
      sample_inputs: [],
    };
    const poller = new StubPoller(cr);
    const publisher = new CapturePublisher();
    const r = await runOnce({
      config: cfg,
      logger: pino({ level: 'silent' }),
      projectRoot: root,
      deps: {
        poller,
        resolveSkillDir: () => skillDir,
        linearDeps: {
          cli: passingCli,
          llm: makeFlexibleLlm(2, REVISED),
          publisher,
        },
        iterativeDeps: {
          cli: passingCli,
          llm: makeFlexibleLlm(2, REVISED),
          publisher,
          loadEvalCases: async () => ({ newCases: [], regressionCases: [] }),
        },
      },
    });
    expect(r.kind).toBe('iterative');
    if (r.kind === 'iterative') expect(r.crId).toBe('cr-enh');
  });
});

describe('orchestrator — runBootstrap', () => {
  it('runs iterative pipeline in bootstrap mode without CR API', async () => {
    const REVISED_BOOTSTRAP = [
      '```markdown',
      '---',
      'name: brand-new',
      'description: revised',
      '---',
      '',
      '# brand-new',
      '',
      '## Goal',
      '',
      'goal',
      '',
      '```',
    ].join('\n');
    const newSkillDir = path.join(root, 'brand-new');
    fs.mkdirSync(newSkillDir, { recursive: true });

    const r = await runBootstrap({
      task: 'do new things',
      sampleInputs: ['s1', 's2'],
      skillName: 'brand-new',
      skillDir: newSkillDir,
      config: cfg,
      logger: pino({ level: 'silent' }),
      projectRoot: root,
      deps: {
        cli: passingCli,
        llm: makeFlexibleLlm(2, REVISED_BOOTSTRAP),
        publisher: new CapturePublisher(),
        loadEvalCases: async () => ({ newCases: [], regressionCases: [] }),
      },
    });
    expect(r.status).toBe('completed');
    expect(r.skill?.name).toBe('brand-new');
    expect(r.runId).toMatch(/^bootstrap-brand-new-/);
  });
});
