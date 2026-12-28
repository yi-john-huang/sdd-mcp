#!/usr/bin/env node

/**
 * Main CLI entry point for sdd-mcp commands
 *
 * Usage:
 *   npx sdd-mcp-server setup-global [options]
 *   npx sdd-mcp-server clean-repo [options]
 *   npx sdd-mcp-server --help
 */

import { mainCleanRepo } from './clean-repo.js';
import { mainGlobalSetup } from './setup-global.js';

const HELP = `
SDD MCP CLI

Usage: npx sdd-mcp-server <command> [options]

Commands:
  setup-global      Install the user-level runtime, Skills, and agents
  clean-repo        Remove files that older per-repository installs left behind
  context-report    Measure installed guidance and optional session usage

setup-global options:
  --target <target>     claude-code, codex, omp, or antigravity (default: all four)
  --model-roles <file>  Role model/effort and orchestrator overrides
                        (default: ~/.config/sdd-mcp/model-roles.yaml when it exists)
  --check-model-roles   Validate the resolved model-roles file without writing host files

clean-repo options:
  --dry-run             Show the planned changes only (default)
  --apply               Make the changes; .spec/ and files you modified stay
  --project <dir>       Repository to clean (default: current directory)

Options:
  --help, -h        Show this help message

Examples:
  npx sdd-mcp-server setup-global
  npx sdd-mcp-server setup-global --target codex --model-roles models.yaml
  npx sdd-mcp-server clean-repo
  npx sdd-mcp-server clean-repo --apply

Running without a command starts the MCP server (for IDE integrations).
`;

const REMOVED_COMMANDS: ReadonlySet<string> = new Set(['install', 'install-skills', 'migrate-kiro', 'migrate-steering']);

function removedCommandMessage(command: string): string {
  return `"${command}" was removed in v7.0. sdd-mcp now installs once per user, not once per repository.

  1. Install or update the user-level setup:  npx sdd-mcp-server setup-global
  2. Preview the per-repository cleanup:      npx sdd-mcp-server clean-repo
  3. Make the cleanup changes:                npx sdd-mcp-server clean-repo --apply

clean-repo never changes .spec/.`;
}

/** The report script ships as plain ESM beside dist/, so load it at run time. */
async function runContextReport(args: string[]): Promise<number> {
  const script = new URL('../../scripts/context-usage-report.mjs', import.meta.url);
  const { runCli } = await import(script.href) as { runCli(argv: string[]): Promise<number> };
  return runCli(args);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  if (!command || command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  if (REMOVED_COMMANDS.has(command)) {
    console.error(removedCommandMessage(command));
    process.exitCode = 1;
    return;
  }

  switch (command) {
    case 'setup-global':
      await mainGlobalSetup(args);
      break;
    case 'clean-repo':
      await mainCleanRepo(args);
      break;
    case 'context-report':
      process.exitCode = await runContextReport(args);
      break;
    default:
      console.error(`Unknown command: ${command}`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error('Error:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
