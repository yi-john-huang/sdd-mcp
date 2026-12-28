import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const repositoryRoot = process.cwd();

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

describe('compiled target-aware CLI journeys', () => {
  beforeAll(() => {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: repositoryRoot,
      stdio: 'ignore',
    });
  });

  it.each(['sdd-entry.js', 'dist/cli/sdd-mcp-cli.js'])('dispatches isolated global setup through %s', script => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-global-dispatch-'));
    const cwd = path.join(temporary, 'project');
    const home = path.join(temporary, 'home');
    fs.mkdirSync(cwd);
    fs.mkdirSync(home);
    const env = {
      ...process.env, HOME: home, USERPROFILE: home,
      CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
      CODEX_HOME: path.join(home, 'codex'),
      PI_CODING_AGENT_DIR: path.join(home, 'omp'),
    };
    try {
      const invalid = spawnSync(process.execPath, [path.join(repositoryRoot, script), 'setup-global', '--all-tools'], {
        cwd, env, encoding: 'utf8', timeout: 10_000,
      });
      expect(invalid.status).toBe(1);
      expect(fs.readdirSync(home)).toEqual([]);
      const result = spawnSync(process.execPath, [path.join(repositoryRoot, script), 'setup-global', '--target', 'codex'], {
        cwd, env, encoding: 'utf8', timeout: 10_000,
      });
      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(home, 'codex/config.toml'))).toBe(true);
      expect(fs.existsSync(path.join(home, '.agents/skills/sdd-requirements/SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(home, 'claude'))).toBe(false);
      expect(fs.existsSync(path.join(home, 'omp'))).toBe(false);
      expect(fs.readdirSync(cwd)).toEqual([]);
      const conflictPath = fs.realpathSync(path.join(home, 'codex/config.toml'));
      const conflictBytes = fs.readFileSync(conflictPath, 'utf8').replace('"npx"', '"secret-custom-command"');
      fs.writeFileSync(conflictPath, conflictBytes);
      const conflict = spawnSync(process.execPath, [path.join(repositoryRoot, script), 'setup-global', '--target', 'codex'], {
        cwd, env, encoding: 'utf8', timeout: 10_000,
      });
      expect(conflict.status).toBe(1);
      expect(conflict.stdout).toContain('Preserved conflicts');
      expect(conflict.stdout).toContain(`[runtime] ${conflictPath}`);
      expect(conflict.stdout + conflict.stderr).not.toContain('secret-custom-command');
      expect(fs.readFileSync(conflictPath, 'utf8')).toBe(conflictBytes);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it.each(['sdd-entry.js', 'dist/cli/sdd-mcp-cli.js'])('installs user-level agents through %s', script => {
    withSandbox(({ cwd, home, env }) => {
      const result = runCli(script, ['setup-global', '--target', 'codex'], cwd, env);
      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(home, 'codex/agents/planner.toml'))).toBe(true);
      expect(fs.readdirSync(cwd)).toEqual([]);
    });
  });

  it.each(
    ['sdd-entry.js', 'dist/cli/sdd-mcp-cli.js'].flatMap(script =>
      ['install', 'install-skills', 'migrate-kiro', 'migrate-steering'].map(command => [script, command])),
  )('%s refuses the removed %s command with guidance and no writes', (script, command) => {
    withSandbox(({ cwd, home, env }) => {
      const result = runCli(script, [command, '--target', 'codex'], cwd, env);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('v7.0');
      expect(result.stderr).toContain('setup-global');
      expect(result.stderr).toContain('clean-repo');
      expect(fs.readdirSync(cwd)).toEqual([]);
      expect(fs.readdirSync(home)).toEqual([]);
    });
  });

  it.each(['sdd-entry.js', 'dist/cli/sdd-mcp-cli.js'])('plans, applies, and rejects clean-repo through %s', script => {
    withSandbox(({ cwd, env }) => {
      const config = path.join(cwd, '.mcp.json');
      fs.writeFileSync(config, '{"mcpServers":{"sdd-mcp":{"command":"npx","args":["-y","sdd-mcp-server@6.2.0"]}}}');
      const planned = runCli(script, ['clean-repo'], cwd, env);
      expect(planned.status).toBe(0);
      expect(planned.stdout).toContain('Would delete (1)');
      expect(fs.existsSync(config)).toBe(true);
      const invalid = runCli(script, ['clean-repo', '--apply', '--dry-run'], cwd, env);
      expect(invalid.status).toBe(1);
      expect(fs.existsSync(config)).toBe(true);
      const applied = runCli(script, ['clean-repo', '--apply', '--project', cwd], cwd, env);
      expect(applied.status).toBe(0);
      expect(fs.readdirSync(cwd)).toEqual([]);
    });
  });

  it('lists only the supported commands in the help text', () => {
    withSandbox(({ cwd, env }) => {
      const result = runCli('sdd-entry.js', ['--help'], cwd, env);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('setup-global');
      expect(result.stdout).toContain('--check-model-roles');
      expect(result.stdout).toContain('clean-repo');
      expect(result.stdout).not.toContain('migrate-');
    });
  });

  it('validates official, T3 Code, Orca, and consensus YAML via compiled setup-global --check-model-roles without leaking secrets or writing files', () => {
    withSandbox(({ cwd, home, env }) => {
      const defaults = runCli('dist/cli/sdd-mcp-cli.js', ['setup-global', '--check-model-roles'], cwd, env);
      expect(defaults.status).toBe(0);
      expect(defaults.stdout).toContain('defaults');
      expect(fs.readdirSync(home)).toEqual([]);

      const officialYaml = path.join(cwd, 'official.yaml');
      fs.writeFileSync(officialYaml, 'modelRoles:\n  planner: openai-codex/gpt-6-sol:high\n');
      expect(runCli('dist/cli/sdd-mcp-cli.js', ['setup-global', '--check-model-roles', '--model-roles', officialYaml], cwd, env).status).toBe(0);

      const fullYaml = path.join(cwd, 'full.yaml');
      fs.writeFileSync(fullYaml, [
        'orchestrator: auto',
        'modelRoles:',
        '  reviewer:',
        '    t3Code: { providerInstanceId: codex, model: gpt-6.3-astra, options: { reasoningEffort: xhigh } }',
        '    orca: { agent: codex, model: gpt-6.3-astra, effort: xhigh }',
        'approvalConsensus:',
        '  enabled: true',
        '  phases: [requirements, design]',
        '  t3Code:',
        '    - { name: fable-5-2, providerInstanceId: claudeAgent, model: claude-fable-5-2 }',
      ].join('\n'));
      const valid = runCli('dist/cli/sdd-mcp-cli.js', ['setup-global', '--check-model-roles', '--model-roles', fullYaml], cwd, env);
      expect(valid.status).toBe(0);
      expect(valid.stdout).toContain('reviewer');
      expect(valid.stdout).toContain('Approval consensus: enabled (requirements, design; reviewers: fable-5-2)');
      expect(fs.readdirSync(home)).toEqual([]);

      const disabledConsensusYaml = path.join(cwd, 'disabled-consensus.yaml');
      fs.writeFileSync(disabledConsensusYaml, [
        'approvalConsensus:',
        '  enabled: false',
        '  t3Code:',
        '    - { name: fable-5-2, providerInstanceId: claudeAgent, model: claude-fable-5-2 }',
      ].join('\n'));
      const disabledCheck = runCli('dist/cli/sdd-mcp-cli.js', ['setup-global', '--check-model-roles', '--model-roles', disabledConsensusYaml], cwd, env);
      expect(disabledCheck.status).toBe(0);
      expect(disabledCheck.stdout).toContain('Approval consensus: disabled (saved reviewers: fable-5-2)');
      expect(fs.readdirSync(home)).toEqual([]);

      const badYaml = path.join(cwd, 'bad.yaml');
      fs.writeFileSync(badYaml, 'orchestrator: sk-SECRET123\nDUMMY_PRIVATE_VALUE: 1\n');
      const invalid = runCli('dist/cli/sdd-mcp-cli.js', ['setup-global', '--check-model-roles', '--model-roles', badYaml], cwd, env);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).not.toContain('sk-SECRET123');
      expect(invalid.stderr).not.toContain('DUMMY_PRIVATE_VALUE');
      expect(fs.readdirSync(home)).toEqual([]);

      const applied = runCli('dist/cli/sdd-mcp-cli.js', ['setup-global', '--target', 'codex', '--model-roles', fullYaml], cwd, env);
      expect(applied.status).toBe(0);
      const installedReview = fs.readFileSync(path.join(home, '.agents/skills/sdd-review/SKILL.md'), 'utf8');
      expect(installedReview).toContain('T3 Code (active overrides local');
      expect(installedReview).toContain('Orca (overrides local; T3 wins');
    });
  });

  function withSandbox(run: (sandbox: { cwd: string; home: string; env: NodeJS.ProcessEnv }) => void): void {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-cli-sandbox-'));
    const cwd = path.join(temporary, 'project');
    const home = path.join(temporary, 'home');
    fs.mkdirSync(cwd);
    fs.mkdirSync(home);
    try {
      run({
        cwd, home,
        env: {
          ...process.env, HOME: home, USERPROFILE: home, FORCE_COLOR: '0',
          CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
          CODEX_HOME: path.join(home, 'codex'),
          PI_CODING_AGENT_DIR: path.join(home, 'omp'),
        },
      });
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }

  function runCli(script: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): CliResult {
    const { status, stdout, stderr } = spawnSync(
      process.execPath, [path.join(repositoryRoot, script), ...args], { cwd, env, encoding: 'utf8', timeout: 10_000 });
    return { status, stdout, stderr };
  }
});
