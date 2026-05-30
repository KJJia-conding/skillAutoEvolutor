#!/usr/bin/env node
/**
 * skill-evol CLI entry point.
 *
 * Subcommands are wired in incrementally as the corresponding pipeline modules
 * land (see plan Units 19-22). For now this stub provides --version / --help
 * and a placeholder for each planned subcommand so users get a discoverable
 * surface from day one.
 */

import { Command } from 'commander';
import { VERSION } from './index.js';

const program = new Command();

program
  .name('skill-evol')
  .description(
    'Skill self-evolution pipeline — bootstrap, iterate and ship Claude Code skills.'
  )
  .version(VERSION, '-v, --version', 'print version')
  .option('--config <path>', 'path to YAML config (default: config/default.yaml)')
  .option('--verbose', 'verbose logging');

program
  .command('bootstrap')
  .description('Bootstrap a brand-new skill from a task description and sample inputs (R=0).')
  .requiredOption('--task <file>', 'task description markdown file')
  .requiredOption('--samples <dir>', 'directory of sample input files')
  .requiredOption('--skill-name <name>', 'name of the skill to create')
  .option('--out <dir>', 'output directory for the finalized skill')
  .action(() => {
    console.error('bootstrap: not yet implemented (planned in Unit 21).');
    process.exit(2);
  });

program
  .command('iterate')
  .description('Run the iterative pipeline against an existing skill directory.')
  .requiredOption('--skill <dir>', 'path to existing skill directory')
  .requiredOption('--intent <text>', 'natural-language change intent')
  .option('--type <change-type>', 'enhance_rule | add_rule', 'enhance_rule')
  .action(() => {
    console.error('iterate: not yet implemented (planned in Unit 21).');
    process.exit(2);
  });

program
  .command('run')
  .description('Pull one pending change request and run the full pipeline once.')
  .option('--once', 'run a single tick and exit', true)
  .action(() => {
    console.error('run: not yet implemented (planned in Unit 21).');
    process.exit(2);
  });

program
  .command('daemon')
  .description('Run as a long-lived process polling change requests on cron.')
  .action(() => {
    console.error('daemon: not yet implemented (planned in Unit 21).');
    process.exit(2);
  });

program
  .command('force-unlock')
  .description('Remove the .rolled_back marker for a run (use with care).')
  .requiredOption('--run-id <id>', 'run id to unlock')
  .action(() => {
    console.error('force-unlock: not yet implemented (planned in Unit 6).');
    process.exit(2);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  // Friendly top-level error: print message + non-zero exit, never crash with a raw stack.
  const message = err instanceof Error ? err.message : String(err);
  console.error(`skill-evol error: ${message}`);
  process.exit(1);
});
