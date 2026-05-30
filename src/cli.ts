#!/usr/bin/env node
/**
 * skill-evol CLI entry point.
 *
 * 子命令：
 *   - bootstrap   从 0 引导一个新 skill (R=0)
 *   - iterate     迭代优化已有 skill
 *   - run         拉一条 CR 跑一次
 *   - daemon      守护进程按 cron 轮询
 *   - force-unlock 解除 .rolled_back 闭锁
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';
import { VERSION } from './index.js';
import { loadConfig, DEFAULT_CONFIG_PATH } from './core/config.js';
import { createLogger } from './core/logger.js';
import { LlmClient } from './core/llm-client.js';
import { SpawnClaudeCli } from './core/claude-cli.js';
import { NoopPublisher } from './publishers/publisher.js';
import { HttpChangePoller, NoopChangePoller } from './transports/change-poller.js';
import {
  runOnce,
  runBootstrap,
  runDaemon,
} from './pipelines/orchestrator.js';
import { runIterative } from './pipelines/iterative.js';
import { forceUnlock } from './core/backup.js';
import { loadSkill } from './core/skill-io.js';
import type { ChangeRequest, ChangeType } from './types/change-request.js';
import type { Config } from './core/config.js';
import type { TaskContext } from './types/skill.js';

const program = new Command();

program
  .name('skill-evol')
  .description(
    'Skill self-evolution pipeline — bootstrap, iterate and ship Claude Code skills.',
  )
  .version(VERSION, '-v, --version', 'print version')
  .option('--config <path>', 'path to YAML config', DEFAULT_CONFIG_PATH)
  .option('--verbose', 'verbose logging');

// -------------- bootstrap --------------
program
  .command('bootstrap')
  .description('Bootstrap a brand-new skill from a task description and sample inputs (R=0).')
  .requiredOption('--task <file>', 'task description markdown file')
  .requiredOption('--samples <dir>', 'directory of sample input files')
  .requiredOption('--skill-name <name>', 'name of the skill to create')
  .option('--out <dir>', 'output directory for the finalized skill (default: ./skills/<name>)')
  .action(async (opts: {
    task: string;
    samples: string;
    skillName: string;
    out?: string;
  }) => {
    const config = loadOrFail(program.opts<{ config: string }>().config);
    const logger = createLogger(config);
    const taskText = readFileOrFail(opts.task);
    const samples = listFiles(opts.samples).map((p) => fs.readFileSync(p, 'utf-8'));
    const skillDir = opts.out ?? path.resolve('skills', opts.skillName);
    fs.mkdirSync(skillDir, { recursive: true });
    const r = await runBootstrap({
      task: taskText,
      sampleInputs: samples,
      skillName: opts.skillName,
      skillDir,
      config,
      logger,
      projectRoot: process.cwd(),
      deps: {
        cli: new SpawnClaudeCli(),
        llm: new LlmClient(config),
        publisher: new NoopPublisher(),
      },
    });
    console.log(JSON.stringify({ runId: r.runId, status: r.status }, null, 2));
    if (r.status !== 'completed') process.exit(2);
  });

// -------------- iterate --------------
program
  .command('iterate')
  .description('Run the iterative pipeline against an existing skill directory.')
  .requiredOption('--skill <dir>', 'path to existing skill directory')
  .requiredOption('--intent <text>', 'natural-language change intent')
  .option(
    '--type <change-type>',
    'enhance_rule | add_rule',
    'enhance_rule',
  )
  .action(async (opts: { skill: string; intent: string; type: string }) => {
    const config = loadOrFail(program.opts<{ config: string }>().config);
    const logger = createLogger(config);
    const changeType = parseChangeType(opts.type);
    const skill = loadSkill(opts.skill);
    const cr: ChangeRequest = {
      id: `cli-${skill.name}-${Date.now()}`,
      skill: skill.name,
      intent: opts.intent,
      change_type: changeType,
      target_files: ['SKILL.md'],
      sample_inputs: [],
    };
    const task: TaskContext = {
      skillName: skill.name,
      skillDir: opts.skill,
      changeType,
      instruction: opts.intent,
      evalDir: path.join(config.paths.evals_root, skill.name),
      trainEvalSet: {},
      testEvalSet: {},
    };
    const r = await runIterative({
      cr,
      currentSkill: skill,
      task,
      config,
      logger,
      mode: 'iterative',
      deps: {
        cli: new SpawnClaudeCli(),
        llm: new LlmClient(config),
        publisher: new NoopPublisher(),
      },
    });
    console.log(JSON.stringify({ runId: cr.id, status: r.finalState.status }, null, 2));
    if (r.finalState.status !== 'completed') process.exit(2);
  });

// -------------- run --------------
program
  .command('run')
  .description('Pull one pending change request and run the full pipeline once.')
  .option('--once', 'run a single tick and exit', true)
  .action(async () => {
    const config = loadOrFail(program.opts<{ config: string }>().config);
    const logger = createLogger(config);
    const llm = new LlmClient(config);
    const cli = new SpawnClaudeCli();
    const r = await runOnce({
      config,
      logger,
      projectRoot: process.cwd(),
      deps: {
        poller:
          config.api.base_url.length > 0
            ? new HttpChangePoller(config, logger)
            : new NoopChangePoller(),
        linearDeps: { cli, llm, publisher: new NoopPublisher() },
        iterativeDeps: { cli, llm, publisher: new NoopPublisher() },
      },
    });
    console.log(JSON.stringify(r, null, 2));
  });

// -------------- daemon --------------
program
  .command('daemon')
  .description('Run as a long-lived process polling change requests on cron.')
  .action(async () => {
    const config = loadOrFail(program.opts<{ config: string }>().config);
    const logger = createLogger(config);
    const llm = new LlmClient(config);
    const cli = new SpawnClaudeCli();
    const handle = runDaemon({
      config,
      logger,
      projectRoot: process.cwd(),
      deps: {
        poller:
          config.api.base_url.length > 0
            ? new HttpChangePoller(config, logger)
            : new NoopChangePoller(),
        linearDeps: { cli, llm, publisher: new NoopPublisher() },
        iterativeDeps: { cli, llm, publisher: new NoopPublisher() },
      },
    });
    process.on('SIGINT', () => {
      handle.stop();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      handle.stop();
      process.exit(0);
    });
    // 守住进程
    await new Promise(() => {});
  });

// -------------- force-unlock --------------
program
  .command('force-unlock')
  .description('Remove the .rolled_back marker for a run (use with care).')
  .requiredOption('--run-id <id>', 'run id to unlock')
  .action((opts: { runId: string }) => {
    const config = loadOrFail(program.opts<{ config: string }>().config);
    const ok = forceUnlock(opts.runId, config);
    console.log(JSON.stringify({ runId: opts.runId, unlocked: ok }, null, 2));
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`skill-evol error: ${message}`);
  process.exit(1);
});

// ---------------- helpers ----------------

function loadOrFail(p: string): Config {
  try {
    return loadConfig(p);
  } catch (err) {
    console.error(
      `failed to load config (${p}): ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}

function readFileOrFail(p: string): string {
  if (!fs.existsSync(p)) {
    console.error(`file not found: ${p}`);
    process.exit(1);
  }
  return fs.readFileSync(p, 'utf-8');
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    console.error(`samples dir not found: ${dir}`);
    process.exit(1);
  }
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = fs.statSync(full);
    if (st.isFile()) out.push(full);
  }
  out.sort();
  return out;
}

function parseChangeType(raw: string): ChangeType {
  const allowed: ChangeType[] = [
    'fix_output',
    'adjust_trigger',
    'enhance_rule',
    'add_rule',
  ];
  if (allowed.includes(raw as ChangeType)) return raw as ChangeType;
  console.error(`invalid --type ${raw}; expected one of ${allowed.join(', ')}`);
  process.exit(1);
}
