#!/usr/bin/env node

/**
 * Main CLI entry point for sdd-mcp commands
 *
 * Usage:
 *   npx sdd-mcp install [options]           # Install target-native SDD components
 *   npx sdd-mcp install-skills [options]    # Alias for install --skills
 *   npx sdd-mcp migrate-kiro [options]
 *   npx sdd-mcp --help
 */

import {
  cliExitCode,
  main as installSkillsMain,
  mainInstall as installMain,
} from './install-skills.js';
import { main as migrateKiroMain } from './migrate-kiro.js';
import { main as migrateSteeringMain } from './migrate-steering.js';
import { mainGlobalSetup } from './setup-global.js';

const HELP = `
SDD MCP CLI

Usage: npx sdd-mcp-server <command> [options]

Commands:
  setup-global      Install personal runtime and Skills for all four hosts
  install           Install target-native SDD components (recommended)
  install-skills    Alias for target-aware install --skills
  migrate-kiro      Migrate .kiro directory to .spec (v2.1.0+)
  migrate-steering  Migrate steering docs to consolidated components (v3.1.0+)

Options:
  --help, -h        Show this help message

Agent Target:
  --target <target> Choose codex, claude-code, omp, or antigravity
  --codex           Deprecated alias for --target codex
  --model-roles <file>  Override installed SDD agent models/efforts from project YAML

Additional Integrations:
  --antigravity     Deprecated: legacy .agent/ symlinks; use --target antigravity
  --all-tools       Install Claude Code, Codex, OMP, and Antigravity

Examples:
  npx sdd-mcp-server setup-global                # User-level runtime and Skills
  npx sdd-mcp-server setup-global --target codex # One host only
  npx sdd-mcp-server install                     # Lean target-native install
  npx sdd-mcp-server install --skills            # Install skills only
  npx sdd-mcp-server install --steering          # Install steering only
  npx sdd-mcp-server install --list              # List available content
  npx sdd-mcp-server install --profile full      # Prompt for the target agent
  npx sdd-mcp-server install --target codex      # Native Codex install
  npx sdd-mcp-server install --target omp        # Native Oh My Pi install
  npx sdd-mcp-server install --target antigravity # Native Antigravity CLI install
  npx sdd-mcp-server install --target codex --profile full --model-roles models.yaml
  npx sdd-mcp-server install --all-tools         # All four native targets
  npx sdd-mcp-server install-skills              # Alias for install --skills
  npx sdd-mcp-server install-skills --list       # List available skills
  npx sdd-mcp-server migrate-kiro                # Migrate .kiro to .spec
  npx sdd-mcp-server migrate-kiro --dry-run      # Preview migration
  npx sdd-mcp-server migrate-steering            # Migrate static steering docs
  npx sdd-mcp-server migrate-steering --dry-run  # Preview steering migration

Running without a command starts the MCP server (for IDE integrations).
`;

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === '--help' || command === '-h') {
    console.log(HELP);
    process.exit(0);
  }

  switch (command) {
    case 'setup-global':
      await mainGlobalSetup(args.slice(1));
      break;

    case 'install':
      // Unified target-aware component installer
      process.argv = [process.argv[0], process.argv[1], ...args.slice(1)];
      await installMain();
      break;

    case 'install-skills':
      // Target-aware skills-only alias
      process.argv = [process.argv[0], process.argv[1], ...args.slice(1)];
      await installSkillsMain();
      break;

    case 'migrate-kiro':
      // Remove the command from args and pass the rest to migrate-kiro
      process.argv = [process.argv[0], process.argv[1], ...args.slice(1)];
      await migrateKiroMain();
      break;

    case 'migrate-steering':
      // Remove the command from args and pass the rest to migrate-steering
      process.argv = [process.argv[0], process.argv[1], ...args.slice(1)];
      await migrateSteeringMain();
      break;

    default:
      console.error(`Unknown command: ${command}`);
      console.log(HELP);
      process.exit(1);
  }
}

main().catch((error) => {
  console.error('Error:', error.message);
  process.exit(cliExitCode(error));
});
