import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pino from 'pino';
import { runIterative } from '../../src/pipelines/iterative.js';
import type { Config } from '../../src/core/config.js';
import type { ChangeRequest } from '../../src/types/change-request.js';
import type { IClaudeCli } from '../../src/core/claude-cli.js';
import type { LlmClient } from '../../src/core/llm-client.js';
import type { Publisher } from '../../src/publishers/publisher.js';
import type { TaskContext, Skill } from '../../src/types/skill.js';
import type { Strategy } from '../../src/types/trial.js';

let root: string;
let cfg: Config;
let skillDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'iter-pipe-'));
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
      pass_rates: { new_case: 0.0, regression: 0.0, delta: 0.0 },
      max_retries: 1,
    },
    iteration: {
      rounds: 2,
      explore_width: 2,
      max_audit_retries: 1,
      round_timeout: 60,
      pipeline_timeout: 60,
      simple_types: [],
      iterative_types: [],
      audit_checks: { enable_check_8: false, enable_check_9: false },
    },
    api: { base_url: '', poll_path: '', update_path: '', timeout_seconds: 30 },
    cron: { schedule: '*/30 * * * *' },
    webhook: { url: '' },
    orphan: { ttl_seconds: 7200 },
    logging: { level: 'silent' },
  } as unknown as Config;

  skillDir = path.join(root, 'skill-x');
  fs.mkdirSync(skillDir, { recursive: true });
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const CR: ChangeRequest = {
  id: 'cr-i-1',
  skill: 'skill-x',
  intent: 'enhance',
  change_type: 'enhance_rule',
  target_files: ['SKILL.md'],
  sample_inputs: [],
};

function task(): TaskContext {
  return {
    skillName: 'skill-x',
    skillDir,
    changeType: 'enhance_rule',
    instruction: 'tighten',
    evalDir: path.join(cfg.paths.evals_root, 'skill-x'),
    trainEvalSet: {},
    testEvalSet: {},
  };
}

function baseSkill(): Skill {
  return {
    name: 'skill-x',
    description: 'd',
    body: '# T\n\n## Section A\n\na\n\n## Section B\n\nb\n',
    scripts: {},
    references: {},
    sourceDir: skillDir,
  };
}

function strats(n: number): Strategy[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `s-${i}`,
    approach: `a-${i}`,
    toolPreference: 'r',
    abstractionLevel: 'l',
    focusArea: `f-${i}`,
  }));
}

/**
 * 让 LLM 按 system prompt 内容选择 mock 输出。
 *   - "design diverse skill-execution strategies" → 返回 K 条策略
 *   - "trace analyst" → 返回 Delta JSON
 *   - "skill patcher" → 返回 SKILL.md 修订
 *   - 其他 (audit) → callIsolated 处理
 */
function makeFlexibleLlm(opts: {
  K: number;
  patcherText: string;
  auditPasses: boolean;
}): LlmClient {
  return {
    call: vi.fn(async (params: { system?: string }) => {
      const sys = params.system ?? '';
      let text = '';
      if (sys.includes('design diverse skill-execution strategies')) {
        text = JSON.stringify(strats(opts.K));
      } else if (sys.includes('trace analyst')) {
        text = JSON.stringify({
          missingGuidance: ['always read input first'],
          misleadingGuidance: [],
          uncoveredPatterns: [],
          reusableCode: [],
          sourceTraceIds: [],
        });
      } else if (sys.includes('skill patcher')) {
        text = opts.patcherText;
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
      text: JSON.stringify({
        passed: opts.auditPasses,
        detail: 'mock audit detail',
        fixHint: 'mock fix hint',
      }),
      inputTokens: 1,
      outputTokens: 1,
      model: 'sonnet',
      stopReason: 'end_turn',
    })),
    getTokensUsed: () => 100,
  } as unknown as LlmClient;
}

function passingCli(): IClaudeCli {
  return {
    async run(opts) {
      return {
        triggered: true,
        events: [{ type: 'message_start' }],
        text:
          'a long enough output to score positively '.repeat(20) +
          (opts.skillDir ?? ''),
        exitCode: 0,
        wallClockSeconds: 0.05,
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

describe('iterative pipeline — happy path', () => {
  it('R=2, all rounds accept → state→completed, finalize artifacts written', async () => {
    const llm = makeFlexibleLlm({ K: 2, patcherText: REVISED, auditPasses: true });
    const publisher = new CapturePublisher();
    const r = await runIterative({
      cr: CR,
      currentSkill: baseSkill(),
      task: task(),
      config: cfg,
      logger: pino({ level: 'silent' }),
      mode: 'iterative',
      deps: {
        cli: passingCli(),
        llm,
        publisher,
        loadEvalCases: async () => ({ newCases: [], regressionCases: [] }),
      },
    });
    expect(r.finalState.status).toBe('completed');
    expect(publisher.published).toBe(1);
    expect(r.finalSkill?.description).toBe('revised');
    const finalSkillPath = path.join(
      cfg.paths.runs_root,
      'cr-i-1',
      '99_final',
      'finalized_skill.json',
    );
    expect(fs.existsSync(finalSkillPath)).toBe(true);
    expect(r.finalState.acceptedVersions).toHaveLength(2);
  });
});

describe('iterative pipeline — audit short-circuit then no accept', () => {
  it('all rounds short-circuit → no accept → state→failed', async () => {
    const llm = makeFlexibleLlm({ K: 2, patcherText: REVISED, auditPasses: false });
    const publisher = new CapturePublisher();
    await expect(
      runIterative({
        cr: CR,
        currentSkill: baseSkill(),
        task: task(),
        config: cfg,
        logger: pino({ level: 'silent' }),
        mode: 'iterative',
        deps: {
          cli: passingCli(),
          llm,
          publisher,
          loadEvalCases: async () => ({ newCases: [], regressionCases: [] }),
        },
      }),
    ).rejects.toThrow(); // NoAcceptedSkillError
    expect(publisher.published).toBe(0);
  });
});

describe('iterative pipeline — bootstrap mode', () => {
  it('currentSkill=null with mode=bootstrap proceeds and accepts', async () => {
    const REVISED_BOOTSTRAP = [
      '```markdown',
      '---',
      'name: skill-x',
      'description: revised bootstrap',
      '---',
      '',
      '# skill-x',
      '',
      '## Goal',
      '',
      'tighten',
      '',
      '## Workflow',
      '',
      'step 1, step 2.',
      '',
      '```',
    ].join('\n');

    const llm = makeFlexibleLlm({
      K: 2,
      patcherText: REVISED_BOOTSTRAP,
      auditPasses: true,
    });
    const publisher = new CapturePublisher();
    const r = await runIterative({
      cr: CR,
      currentSkill: null,
      task: task(),
      config: cfg,
      logger: pino({ level: 'silent' }),
      mode: 'bootstrap',
      deps: {
        cli: passingCli(),
        llm,
        publisher,
        loadEvalCases: async () => ({ newCases: [], regressionCases: [] }),
      },
    });
    expect(r.finalState.status).toBe('completed');
    expect(r.finalSkill).toBeDefined();
  });
});
