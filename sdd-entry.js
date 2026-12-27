#!/usr/bin/env node
/**
 * Unified entry point for sdd-mcp-server
 *
 * Handles both:
 * - CLI commands (setup-global, clean-repo, context-report)
 * - MCP server mode (default)
 *
 * Usage:
 *   npx sdd-mcp-server setup-global        # CLI: Install the user-level setup
 *   npx sdd-mcp-server clean-repo          # CLI: Preview the per-repository cleanup
 *   npx sdd-mcp-server                     # MCP: Start MCP server
 */

// The last four were removed in v7.0; the CLI prints the replacement instead of starting the server.
const CLI_COMMANDS = ['setup-global', 'clean-repo', 'context-report', 'install', 'install-skills', 'migrate-kiro', 'migrate-steering'];
const args = process.argv.slice(2);
const command = args[0];

if (command && (CLI_COMMANDS.includes(command) || command === '--help' || command === '-h')) {
  // CLI mode - import and run CLI module
  import('./dist/cli/sdd-mcp-cli.js').catch(err => {
    console.error('Failed to load CLI:', err.message);
    process.exit(1);
  });
} else {
  import('./dist/index.js')
    .then(({ startMCPServer }) => startMCPServer())
    .catch(err => {
      console.error('Failed to start MCP server:', err.message);
      process.exitCode = 1;
    });
}
