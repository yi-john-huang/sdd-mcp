import * as fs from 'fs';
import * as path from 'path';
import { SDD_TOOL_NAMES, SDD_TOOL_DEFINITIONS } from '../../../infrastructure/mcp/sddToolDefinitions';
import { PACKAGE_VERSION } from '../../../shared/version';

function read(relativePath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relativePath), 'utf8');
}

describe('target-aware documentation consistency', () => {
  it('keeps root agent guidance target-neutral', () => {
    const guidance = read('AGENTS.md');

    expect(guidance).toMatch(/^# SDD-MCP Project Guidance/);
    expect(guidance).toContain('Claude Code, Codex, and Oh My Pi');
    expect(guidance).toContain('/skill:simple-task');
    expect(guidance).toContain('Sol/xhigh');
    expect(guidance).toContain('Sol/medium');
    expect(guidance).not.toContain('| Skill |');
  });

  it('documents the workflow trust gates, the verify command, and sdd-correct', () => {
    const workflow = read('docs/WORKFLOW.md');
    for (const code of ['RedSetupFailure', 'EvidenceContinuityViolation', 'ObservedArtifactMismatch', 'VerifyCommandMismatch', 'EvidenceCommandInlineEval']) {
      expect(workflow).toContain(`| \`${code}\` |`);
    }
    expect(workflow).toContain('evidence.verifyCommand');
    expect(workflow).toMatch(/### Evidence binding/);
    expect(workflow).toMatch(/inline.*(-e|--eval)/is);
    expect(workflow).toMatch(/one git worktree per slice/i);
    expect(workflow).toMatch(/### Skill changes/);
    expect(workflow).toContain('evals/skills');
    expect(workflow).toContain('sdd-correct');
  });

  it('keeps the requirements reference link with requirements, and the verify command in DEPLOYMENT', () => {
    const paragraphs = read('docs/WORKFLOW.md').split(/\n\n+/);
    const link = paragraphs.find((paragraph) => paragraph.includes('[Requirements Reference]'));
    expect(link).toBeDefined();
    expect(link).not.toContain('Interface Spike');
    expect(read('DEPLOYMENT.md')).toContain('evidence.verifyCommand');
  });

  it('states the parallel restriction and /sdd-correct in routing and root guidance', () => {
    for (const file of ['docs/MODEL-ROUTING.md', 'AGENTS.md']) {
      const content = read(file);
      expect({ file, worktree: /one git worktree per slice/i.test(content), correct: /sdd-correct/.test(content) })
        .toEqual({ file, worktree: true, correct: true });
    }
  });

  it('describes the binding components, CI steps, and the release entry', () => {
    const architecture = read('ARCHITECTURE.md');
    for (const term of ['WorkingTreeFingerprint', 'EvidenceCommandPolicy', 'verificationDrift']) expect(architecture).toContain(term);
    const deployment = read('DEPLOYMENT.md');
    expect(deployment).toContain('npm run lint:baseline');
    expect(deployment).toMatch(/npm run typecheck[\s\S]*npm run lint[\s\S]*npm test/);
    // These notes shipped in 6.1.0; pin that section so later releases do not move the check.
    const sections = read('CHANGELOG.md').split(/\n## \[/).slice(1);
    expect(sections[0]).toMatch(/^Unreleased\]/);
    const release = sections.find((s) => s.startsWith('6.1.0]')) ?? '';
    for (const term of ['RedSetupFailure', 'verifyCommand', 'drift', 'sdd-correct', 'lint ratchet', 'schema version 5', '17 tools', 'Rollback']) {
      expect(release).toContain(term);
    }
    const readme = read('README.md');
    expect(readme).toContain('sdd-correct');
  });

  it('keeps project steering in step with the package version', () => {
    const tech = read('.spec/steering/tech.md');
    const version = (JSON.parse(read('package.json')) as { version: string }).version;
    expect(tech).toContain(`Current version: \`${version}\``);
    expect(tech).toMatch(/verified execution evidence/i);
    expect(tech).toMatch(/JEV/);
    expect(tech).toMatch(/strict TypeScript/i);
    expect(tech).toMatch(/lint ratchet/i);
    for (const file of ['.spec/steering/product.md', '.spec/steering/structure.md']) {
      expect(read(file)).not.toMatch(/\b5\.0\.0\b|16-tool|\bv5 public API\b/);
    }
  });

  it('keeps project steering in step with the defined tool count', () => {
    const tech = read('.spec/steering/tech.md');
    const defaults = SDD_TOOL_NAMES.filter((name) => name !== 'sdd-jev-check');
    expect(tech).toContain(`exact ${SDD_TOOL_NAMES.length}-tool integrator contract`);
    expect(tech).toContain(`${SDD_TOOL_NAMES.length} tools are defined, and ${defaults.length} are registered by default`);
    expect(tech).toMatch(/`sdd-jev-check` is registered only when JEV is enabled/);
    expect(tech).not.toMatch(/\b1[67]\b[- ]tools?/);
  });

  it('documents the user-level paths of every host in architecture and workflow docs', () => {
    for (const file of ['ARCHITECTURE.md', 'docs/WORKFLOW.md', 'docs/INSTALL-GUIDE.md']) {
      const content = read(file).replaceAll('`H/', '`~/').replaceAll('`C/', '`~/.codex/').replaceAll('`A/', '`~/.omp/agent/');
      for (const location of [
        '~/.claude.json', '~/.claude/skills', '~/.claude/agents',
        '~/.codex/config.toml', '~/.agents/skills', '~/.codex/agents',
        '~/.omp/agent/mcp.json', '~/.omp/agent/skills', '~/.omp/agent/agents',
        '~/.gemini/config/mcp_config.json', '~/.gemini/config/skills', '~/.gemini/config/agents',
      ]) expect({ file, location, found: content.includes(location) }).toEqual({ file, location, found: true });
      expect(content).toContain('sdd-skill-routing.js');
      expect(content).not.toMatch(/\.codex\/guidance|\.(?:claude|omp|agents)\/(?:rules|contexts)\b/);
    }
    expect(read('docs/WORKFLOW.md')).toContain('Resolve primary target');
  });

  it('keeps CLI guidance provider-neutral and global-only', () => {
    const cli = read('src/cli/sdd-mcp-cli.ts');
    const server = read('src/index.ts');
    const adapter = read('src/adapters/cli/SDDToolAdapter.ts');

    expect(cli).toContain('setup-global');
    expect(cli).toContain('clean-repo');
    expect(cli).not.toContain('Install SDD skills AND steering');
    expect(server).not.toContain('installed for Claude Code');
    expect(server).not.toContain('install --target codex --skills');
    expect(server).not.toContain('.claude/commands/');
    expect(adapter).toContain('setup-global');
    expect(read('src/application/services/staticSteering.ts')).not.toContain('.ai agent/');
  });

  it('references only guidance sources that the package ships', () => {
    const readme = read('README.md');

    expect(readme).toContain('`skills/sdd-implement/REFERENCE.md`');
    for (const [, source] of readme.matchAll(/`((?:skills|agents|rules|contexts|hooks|steering|templates)\/[^`<*\s]+)`/g)) {
      expect({ source, exists: fs.existsSync(path.resolve(process.cwd(), source)) }).toEqual({ source, exists: true });
    }
  });

  it('documents a Skill-first journey and confines raw tools to integrator reference', () => {
    const publicGuidance = [
      read('AGENTS.md'),
      read('README.md'),
      read('docs/WORKFLOW.md'),
      read('docs/INSTALL-GUIDE.md'),
    ];

    for (const content of publicGuidance) {
      expect(content).toMatch(/sdd-requirements/);
      expect(content).toMatch(/reload|restart/i);
      expect(content).toMatch(/trust/i);
      expect(content).not.toMatch(/\b(?:user|you)\s+(?:must|should|can|then)?\s*call\s+`?sdd-(?:init|status|approve|context-load|review-test-cases|spec-impl)/i);
    }

    expect(read('README.md')).toContain('Integrator/runtime reference: canonical inventory');
    expect(read('docs/WORKFLOW.md')).toContain('Integrator/runtime reference: exact inventory');
    expect(read('docs/WORKFLOW.md')).toContain('User --> Skill');
    expect(read('docs/WORKFLOW.md')).toContain('Skill --> MCP');
    expect(read('docs/WORKFLOW.md')).toContain('MCP --> Spec');
  });
  it('publishes the versioned changelog with the npm package', () => {
    const packageJson = JSON.parse(read('package.json')) as { files?: unknown };

    expect(Array.isArray(packageJson.files)).toBe(true);
    expect(packageJson.files).toContain('CHANGELOG.md');
  });
});

describe('documented v7 user-level setup', () => {
  const version = (JSON.parse(read('package.json')) as { version: string }).version;
  const guides = [
    'README.md', 'AGENTS.md', 'ARCHITECTURE.md', 'DEPLOYMENT.md',
    'docs/INSTALL-GUIDE.md', 'docs/MODEL-ROUTING.md', 'docs/QUICK-GUIDE.md', 'docs/WORKFLOW.md', 'docs/RELEASING.md',
    '.spec/steering/product.md', '.spec/steering/tech.md', '.spec/steering/structure.md',
  ];
  /** The one place that maps retired names to replacements. */
  const migrationSections: Record<string, RegExp> = {
    'docs/INSTALL-GUIDE.md': /^## Upgrade from 3\.x to 6\.x\n[\s\S]*?(?=^## )/m,
  };
  const activeGuidance = (file: string): string => {
    const content = read(file);
    const section = migrationSections[file];
    if (!section) return content;
    expect(content).toMatch(section);
    // The troubleshooting table names the retired role so that a user can find the fix for the error text.
    return content.replace(section, '').replace(/^\| `Invalid model roles file:.*$/m, '');
  };

  it('has one version across the package, runtime, and Claude plugin manifest', () => {
    const lock = JSON.parse(read('package-lock.json')) as { version: string; packages: Record<string, { version: string }> };
    expect(PACKAGE_VERSION).toBe(version);
    expect(lock.version).toBe(version);
    expect(lock.packages[''].version).toBe(version);
    expect((JSON.parse(read('.claude-plugin/plugin.json')) as { version: string }).version).toBe(version);
    expect(read('ARCHITECTURE.md')).toContain(`**Version**: ${version}`);
    expect(read('docs/INSTALL-GUIDE.md')).toContain(`sdd-mcp-server-${version}.tgz`);
  });

  it.each(['README.md', 'docs/INSTALL-GUIDE.md', 'DEPLOYMENT.md', 'docs/WORKFLOW.md', 'ARCHITECTURE.md'])(
    '%s documents setup-global, clean-repo, and --model-roles', (file) => {
      const content = read(file);
      for (const term of ['setup-global', 'clean-repo', '--model-roles', '~/.config/sdd-mcp/model-roles.yaml']) expect(content).toContain(term);
      expect(content).toMatch(/clean-repo[\s\S]*(?:`--apply`|--apply)/);
      expect(content).toContain('.spec/');
    },
  );

  it.each(guides)('%s recommends no removed command, Skill, agent, or install tree', (file) => {
    const content = activeGuidance(file);
    expect(content).not.toMatch(/sdd-mcp-server(?:@[^\s`]+)? (?:install|install-skills|migrate-kiro|migrate-steering)\b/);
    expect(content).not.toMatch(/sdd-entry\.js install\b/);
    expect(content).not.toMatch(/install-skills|migrate-kiro|migrate-steering|sdd-steering-custom|sdd-test-gen|tdd-guide/);
    expect(content).not.toMatch(/--(?:profile|all-tools|refresh-generated|antigravity)\b/);
    expect(content).not.toMatch(/`(?:rules|contexts|hooks|templates|steering)\/[^`]*`/);
    expect(content).not.toMatch(/handlebars|i18next|acorn|esprima/i);
  });

  it('names the shipped Skill, agent, and dependency counts', () => {
    const skills = fs.readdirSync(path.resolve(process.cwd(), 'skills'));
    const agents = fs.readdirSync(path.resolve(process.cwd(), 'agents')).map((name) => name.replace(/\.md$/, ''));
    const { dependencies } = JSON.parse(read('package.json')) as { dependencies: Record<string, string> };
    expect([skills.length, agents.length, Object.keys(dependencies).length]).toEqual([12, 5, 11]);
    for (const file of ['README.md', 'AGENTS.md', 'DEPLOYMENT.md', 'docs/INSTALL-GUIDE.md', 'docs/WORKFLOW.md', '.spec/steering/product.md']) {
      expect(read(file)).toMatch(new RegExp(`\\b${skills.length} Skills\\b`));
      expect(read(file)).toMatch(new RegExp(`\\b${agents.length} agents\\b`));
    }
    for (const file of ['README.md', 'docs/INSTALL-GUIDE.md', 'docs/MODEL-ROUTING.md']) {
      for (const agent of agents) expect(read(file)).toContain(`\`${agent}\``);
    }
    for (const file of ['ARCHITECTURE.md', 'DEPLOYMENT.md']) {
      const content = read(file);
      expect(content).toContain(`${Object.keys(dependencies).length} runtime dependencies`);
      for (const name of Object.keys(dependencies)) expect(content).toContain(`\`${name}\``);
    }
    expect(read('.spec/steering/tech.md')).toContain(`${Object.keys(dependencies).length} runtime dependencies`);
  });

  it('records the breaking changes and the migration in the 7.0.0 changelog', () => {
    const release = read('CHANGELOG.md').split(/\n## \[/).find((section) => section.startsWith('7.0.0]')) ?? '';
    expect(release).toMatch(/`tdd-guide` now makes `setup-global` fail with a usage error before it touches any host/);
    for (const term of [
      'install-skills', 'migrate-kiro', 'migrate-steering', 'sdd-quality-check', 'sdd-template-render',
      'sdd-validate-design', 'sdd-validate-gap', 'sdd-steering-custom', 'sdd-test-gen', 'prompts/list', 'resources/list',
      'npx sdd-mcp-server setup-global', 'npx sdd-mcp-server clean-repo --apply', '11,801 B', '4,506 B', '6,164 B',
    ]) expect(release).toContain(term);
    expect(release).toMatch(/dry run that changes nothing/);
    expect(release).toMatch(/never touches `\.spec\/`/);
  });

  it('keeps the container files free of removed directories and variables', () => {
    for (const file of ['Dockerfile', 'docker-compose.yml', 'DEPLOYMENT.md']) {
      expect(read(file)).not.toMatch(/PLUGIN_DIR|TEMPLATE_DIR|DATA_DIR|DEFAULT_LANG|MAX_PLUGINS|HOOK_TIMEOUT|sdd_data|\/app\/(?:plugins|templates|data)/);
    }
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toMatch(/^FROM gcr\.io\/distroless\/nodejs18-debian11:nonroot AS production$/m);
    expect(dockerfile).toMatch(/^USER 65532:65532$/m);
    expect(dockerfile).not.toMatch(/^EXPOSE 3000$/m);
    const compose = read('docker-compose.yml');
    expect(compose).toMatch(/^\s+stdin_open:\s*true$/m);
    expect(compose).toMatch(/^\s+restart:\s*"no"$/m);
    expect(compose).not.toMatch(/restart:\s*unless-stopped|\bredis\b|\bnginx\b|^\s+ports:/m);
    expect(read('DEPLOYMENT.md')).toContain('env UID="$(id -u)" GID="$(id -g)" docker compose run');
  });

  it('documents the v7 optimization breakdown clearly and excludes test helpers from dist', () => {
    const doc = read('docs/OPTIMIZATION-v7.md');
    expect(doc).toContain('```mermaid');
    for (const term of ['11,801 B', '4,506 B', '6,164 B', '12', '11 runtime dependencies', '11 Skills', '5 agents', 'estimatedTokens', 'setup-global', 'clean-repo']) {
      expect(doc).toContain(term);
    }
    expect(doc).toMatch(/not certified or conformant ASD-STE100/i);
    expect(read('README.md')).toContain('(docs/OPTIMIZATION-v7.md)');
    expect(read('ARCHITECTURE.md')).toContain('(docs/OPTIMIZATION-v7.md)');
    expect(read('CHANGELOG.md')).toContain('(docs/OPTIMIZATION-v7.md)');
    const tsconfig = JSON.parse(read('tsconfig.json')) as { exclude?: string[] };
    expect(tsconfig.exclude).toContain('src/__tests__/**/*');
  });
});

describe('documented MCP tool contract', () => {
  const names: readonly string[] = SDD_TOOL_NAMES;
  const inventoryDocs = ['README.md', 'docs/WORKFLOW.md', 'ARCHITECTURE.md'];

  it('has 14 tools and ends with the JEV tool', () => {
    expect(names).toHaveLength(14);
    expect(names.at(-1)).toBe('sdd-jev-check');
  });

  it.each(inventoryDocs)('%s names every defined tool and no pruned tool', (file) => {
    const content = read(file);
    for (const name of names) expect(content).toContain(`\`${name}\``);
    for (const pruned of ['sdd-quality-check', 'sdd-template-render', 'sdd-steering-custom', 'sdd-validate-design', 'sdd-validate-gap']) {
      expect(content).not.toContain(`\`${pruned}\``);
    }
  });

  it.each(inventoryDocs)('%s states 14 defined tools with 13 registered by default when JEV is off', (file) => {
    const content = read(file);
    expect(content).toMatch(/\b14\b[- ]tools?|defines (?:the same )?14 tools/);
    expect(content).toMatch(/13 are registered by default.*`sdd-jev-check` is registered only when JEV is enabled/);
    expect(content).not.toMatch(/\b1[67]\b[- ]tools?/);
  });

  it('lists exactly the defined tools in the Claude plugin manifest', () => {
    const manifest = JSON.parse(read('.claude-plugin/plugin.json')) as { tools: Array<{ name: string }> };
    const listed = manifest.tools.map(({ name }) => name);
    expect(new Set(listed)).toEqual(new Set(names));
    expect(listed).toHaveLength(names.length);
  });
});

describe('documented verified execution evidence', () => {
  const skill = read('skills/sdd-implement/SKILL.md');
  const reference = read('skills/sdd-implement/REFERENCE.md');

  it('tells the agent to pass the test command and lets the server observe the exit code', () => {
    expect(skill).toContain('run.argv');
    expect(skill).toMatch(/server (?:runs|executes) (?:it|the command)[^.]*(?:observed|records)/i);
    expect(skill).not.toContain('Record the observed command, non-zero exit code');
    expect(skill).not.toMatch(/record(?:ed|s)? the (?:observed )?(?:command, )?(?:non-)?zero exit code/i);
  });

  it('runs the JEV red check after RED is recorded and names the setup re-record path', () => {
    expect(skill).not.toContain('Before recording, internally run the JEV `red` check');
    expect(skill.indexOf('run.argv')).toBeGreaterThan(-1);
    expect(skill.indexOf('JEV `red`')).toBeGreaterThan(skill.indexOf('run.argv'));
    expect(skill).toMatch(/`setup`[^.]*record(?:ing)? RED again/i);
    expect(skill).toMatch(/excerpt/);
  });

  it('shows run.argv in the progress example and never an agent-typed exit code', () => {
    expect(reference).toMatch(/run:\s*\{\s*argv:/);
    expect(reference).not.toMatch(/exitCode/);
    expect(reference).not.toMatch(/non-zero exit code, and failure summary/);
  });

  it('documents the settings, the allowlist, the errors, and the rollback', () => {
    const deployment = read('DEPLOYMENT.md');
    const workflow = read('docs/WORKFLOW.md');
    for (const content of [deployment, workflow]) {
      expect(content).toContain('SDD_EVIDENCE_MODE');
      expect(content).toContain('SDD_EVIDENCE_TIMEOUT_MS');
      expect(content).toMatch(/evidence\.allowedCommands|"allowedCommands"/);
      expect(content).toMatch(/evidence\.passEnv|"passEnv"/);
      expect(content).toMatch(/\bdotnet\b/);
    }
    expect(workflow).toContain('## Verified execution evidence');
    for (const code of ['SelfReportedEvidenceRejected', 'EvidenceCommandNotAllowed', 'EvidenceRunTimedOut', 'EvidenceRunnerUnavailable']) {
      expect(workflow).toContain(code);
    }
    expect(workflow).toMatch(/self-reported/);
    expect(workflow).toMatch(/record RED again/);
    expect(read('ARCHITECTURE.md')).toMatch(/ProcessPort.*NodeProcessAdapter.*EvidenceSettings.*ProjectConfig.*EvidenceRunner/s);
    expect(read('README.md')).toContain('#verified-execution-evidence');
  });

  it('records the verified default and the opt-out in the changelog under Unreleased', () => {
    const unreleased = read('CHANGELOG.md').split('## [5.5.0]')[0]!;
    expect(unreleased).toMatch(/evidence mode is `verified`/);
    expect(unreleased).toContain('SDD_EVIDENCE_MODE=self-reported');
    expect(unreleased).toContain('run.argv');
    expect(unreleased).toMatch(/schema version stays 5/);
  });
});

describe('documented JEV advisory feature', () => {
  const workflow = read('docs/WORKFLOW.md');

  it('documents the settings, key, code opt-in, timeout, and project setting', () => {
    expect(workflow).toContain('Optional JEV advisory');
    for (const setting of ['SDD_JEV_ENABLED', 'SDD_JEV_API_KEY', 'SDD_JEV_ALLOW_CODE', 'SDD_JEV_TIMEOUT_MS', '.spec/sdd-config.json']) {
      expect(workflow).toContain(setting);
    }
    expect(workflow).toMatch(/environment variable wins|env(?:ironment)? .{0,30}wins/i);
  });

  it('documents the data sent, the sidecars, and the ignore policy', () => {
    expect(workflow).toMatch(/redact/i);
    expect(workflow).toMatch(/8 ?KB|8,192/);
    expect(workflow).toContain('.spec/reviews/');
    expect(workflow).toContain('jev-review-');
    expect(workflow).toMatch(/jev-requirements|spec-phase sidecars?/i);
    expect(workflow).toMatch(/git-?ignored?/i);
  });

  it('documents every reason code', () => {
    for (const reason of ['disabled', 'no-key', 'network', 'timeout', 'http-', 'invalid-response', 'code-disabled']) {
      expect(workflow).toContain(reason);
    }
    expect(workflow).toContain('JEV: unavailable (');
  });

  it('states that JEV is advisory and never changes approval or spec.json', () => {
    expect(workflow).toMatch(/never (?:changes|affects) approval/i);
    expect(workflow).toMatch(/never (?:changes|writes)[^.]{0,60}spec\.json|spec\.json[^.]{0,60}unchanged/i);
  });

  it('records the feature in the changelog under Unreleased', () => {
    const unreleased = read('CHANGELOG.md').split('## [5.4.0]')[0]!;
    expect(unreleased).toMatch(/JEV/);
    expect(unreleased).toContain('sdd-jev-check');
  });

  it('documents reviewing committed branch changes with baseRef', () => {
    expect(workflow).toContain('`baseRef`');
    expect(workflow).toContain('invalid-base-ref');
    expect(workflow).toMatch(/Git 2\.30/);
    expect(workflow).toMatch(/merge base/i);
    expect(workflow).toContain('-range-');
    expect(workflow).toMatch(/staged (?:diffs?|changes) only|only (?:the )?staged/i);
    expect(workflow).toMatch(/`--end-of-options`/);
  });

  it('documents the zero-based score scale and never a fallback', () => {
    expect(workflow).toMatch(/zero-based/i);
    expect(workflow).toMatch(/0 (?:to|through) (?:the )?(?:last|highest) level|integer from 0/i);
    expect(workflow).not.toMatch(/one-based|1-based|inferred/i);
  });

  it('records baseRef and the zero-based scale in the changelog under Unreleased', () => {
    const unreleased = read('CHANGELOG.md').split('## [5.4.0]')[0]!;
    expect(unreleased).toContain('`baseRef`');
    expect(unreleased).toMatch(/zero-based/i);
    expect(unreleased).not.toMatch(/one-based|1-based|inferred/i);
    expect(read('README.md')).toContain('`baseRef`');
  });

  it('gives a quick guide that covers every shipped Skill and is linked from the entry docs', () => {
    const guide = read('docs/QUICK-GUIDE.md');
    const skills = fs.readdirSync(path.resolve(process.cwd(), 'skills'))
      .filter((name) => fs.existsSync(path.resolve(process.cwd(), 'skills', name, 'SKILL.md')));

    expect(skills.length).toBeGreaterThan(0);
    for (const skill of skills) expect(guide).toContain(`\`/${skill}\``);
    for (const prefix of ['/', '$', '/skill:']) expect(guide).toContain(`\`${prefix}sdd-requirements`);
    expect(guide).toMatch(/reload|restart/i);
    expect(guide).toMatch(/trust/i);
    expect(guide).not.toMatch(/\b(?:user|you)\s+(?:must|should|can|then)?\s*call\s+`?sdd-(?:init|status|approve|context-load|review-test-cases|spec-impl)/i);
    expect(read('README.md')).toContain('(docs/QUICK-GUIDE.md)');
    expect(read('docs/WORKFLOW.md')).toContain('(QUICK-GUIDE.md)');
  });

  it('documents T3 Code / Orca routing, approvalConsensus, sdd-model-setup, and --check-model-roles across guides and steering', () => {
    const tenDocs = [
      'README.md',
      'AGENTS.md',
      'DEPLOYMENT.md',
      'ARCHITECTURE.md',
      'docs/INSTALL-GUIDE.md',
      'docs/WORKFLOW.md',
      'docs/QUICK-GUIDE.md',
      '.spec/steering/product.md',
      '.spec/steering/tech.md',
      '.spec/steering/structure.md',
    ];
    for (const file of tenDocs) {
      const content = read(file);
      expect({ file, count: /\b12 Skills\b/.test(content) }).toEqual({ file, count: true });
      expect({ file, setup: /sdd-model-setup/.test(content) }).toEqual({ file, setup: true });
      expect({ file, check: /--check-model-roles/.test(content) }).toEqual({ file, check: true });
      expect({ file, consensus: /approvalConsensus/.test(content) }).toEqual({ file, consensus: true });
      expect({ file, orchestrators: /T3 Code/.test(content) && /Orca/.test(content) }).toEqual({ file, orchestrators: true });
    }

    const routing = read('docs/MODEL-ROUTING.md');
    for (const term of [
      'orchestrator',
      't3Code',
      'orca',
      'approvalConsensus',
      'enabled',
      'approval.reviewers',
      'sdd-model-setup',
      '--check-model-roles',
      'ORCA_CLI_COMMAND',
      'orchestrator_capabilities',
      'agy',
      'jev',
    ]) {
      expect(routing).toContain(term);
    }

    // Historical v7.0.0 report preserves 11 Skills untouched.
    expect(read('docs/OPTIMIZATION-v7.md')).toContain('11 Skills');

    const unreleased = read('CHANGELOG.md').split('## [7.0.0]')[0]!;
    for (const term of ['7.1.0', 't3Code', 'orca', 'approvalConsensus', 'sdd-model-setup', '--check-model-roles', 'aliased duplicate keys']) {
      expect(unreleased).toContain(term);
    }
  });
});

describe('documented review rounds and gates', () => {
  const [workflow, routing, quick, readme, agents] = ['docs/WORKFLOW.md', 'docs/MODEL-ROUTING.md', 'docs/QUICK-GUIDE.md', 'README.md', 'AGENTS.md'].map(read) as [string, string, string, string, string];
  const steering = ['product', 'structure', 'tech'].map((name) => read(`.spec/steering/${name}.md`)).join('\n');

  it.each([['docs/WORKFLOW.md', workflow], ['docs/MODEL-ROUTING.md', routing], ['docs/QUICK-GUIDE.md', quick], ['README.md', readme], ['AGENTS.md', agents], ['the steering files', steering]])('%s describes each part of the new behavior', (_name, content) => {
    for (const term of [/review rounds?/i, /at most 5 rounds/i, /code review gate/i, /acceptance regression map/i, /`evidence\.regressionCommand`/, /regression gate/i, /CI report/i, /`codeReview\.escalation`/]) expect(content).toMatch(term);
    expect(content).toMatch(/the human (?:decides|makes the final decision)/i);
  });

  it.each([['docs/QUICK-GUIDE.md', quick], ['README.md', readme], ['AGENTS.md', agents]])('%s names the fallback, the time limit, the follow-ups, and the e2e check', (_name, content) => {
    for (const term of [/fallback reviewer/i, /time limit/i, /follow-ups?/i, /passing e2e run/i]) expect(content).toMatch(term);
  });

  it('describes faster review rounds in the workflow guide', () => {
    for (const heading of ['### Full and fix reviews', '### Fallback reviewer and time limit', '### Follow-up list', '### E2E check of an owner task']) expect(workflow.split('\n')).toContain(heading);
    for (const part of ['30 blocking findings', '12 blocking findings', '`follow-up`', '`record-e2e`', '`defer-e2e`', '`E2ERunMissing`', '`E2ETestMissing`', '`ReviewDeadlineNotReached`', 'one time in a cycle', 'at most one unusual event']) expect(workflow).toContain(part);
  });

  it('has the same table of wake calls as the review rules', () => {
    const rows = (text: string): string[] => text.split('\n').filter((line) => /^\| (?:T3 Code, `delegate_task`|Orca worker|.*, reviewer agent) \|/.test(line));
    const rules = rows(read('skills/sdd-model-setup/references/review-rounds.md'));
    expect(rules).toHaveLength(6);
    expect(rows(workflow)).toEqual(rules);
  });

  it('states the limits of the new checks', () => {
    for (const claim of ['that a reviewer had no quota', 'that a reproduction is true', 'that a `caused_by` value is the real cause', 'that a `confirms` value names the same defect', 'that a named fallback comes from the user config', 'that the human gave an answer', 'that the regression command runs each mapped test']) {
      expect(workflow).toContain(claim);
    }
    expect(workflow).toContain('An added path does not always make a run smaller, because this depends on the test runner.');
  });

  it('describes the review settings of the user config with one example', () => {
    for (const part of ['`reviewRounds.fallback`', '`reviewRounds.timeLimitMinutes`', '10 to 180', 'reviewRounds:\n  fallback:\n    t3Code:', 'Version 7.2.1 rejects the `reviewRounds` section.']) expect(routing).toContain(part);
    expect(routing).toMatch(/warning.*fallback/i);
  });

  it('states what version 7.2.1 does with a new feature', () => {
    const unreleased = read('CHANGELOG.md').split('## [Unreleased]')[1]!.split('## [7.2.1]')[0]!;
    for (const part of ['reviewRounds', 'follow-up', 'record-e2e', 'defer-e2e', 'Version 7.2.1 stops with an error on a feature with version 2 of the gate state, and it changes nothing in the feature.']) expect(unreleased).toContain(part);
  });

  it('states what the runtime cannot prove', () => {
    expect(workflow).toContain('The runtime checks the binding and the order of records. It does not check the identity of the party that produced a verdict, a model name, or a human answer.');
  });

  it('states the limits of the credential check, a downgrade, and a 7.1.0 runtime', () => {
    expect(workflow).toMatch(/credential check finds known forms only/i);
    expect(workflow).toMatch(/pass a secret through `evidence\.passEnv`/i);
    expect(workflow).toMatch(/remove `codeReview` from `model-roles\.yaml` and run `setup-global` again/i);
    expect(workflow).toMatch(/no migration command/i);
    expect(workflow).toMatch(/7\.1\.0 runtime rejects a gated feature between the last task and its completion/i);
  });

  it('names each new setting, action, and error that a user can see', () => {
    for (const name of ['evidence.regressionTimeoutMs', 'review_gates', 'context/gates.md', 'ciReport', 'RegressionCommandMissing', 'RegressionGateFailed', 'RegressionGateBlocked', 'GateNotSatisfied', 'ReviewConsensusMissing', 'ChangeIdentityUnavailable']) {
      expect(workflow).toContain(`\`${name}\``);
    }
    expect(routing).toMatch(/codeReview:\n {2}escalation:\n {4}t3Code:/);
    expect(routing).toMatch(/same model/i);
  });

  it('records the measured tools/list size with 14 defined tools', () => {
    const optimization = read('docs/OPTIMIZATION-v7.md');
    const bytes = (tools: unknown): string => Buffer.byteLength(JSON.stringify(tools), 'utf8').toLocaleString('en-US');
    expect(optimization).toContain(`14 tools are defined and 13 are registered by default: ${bytes(SDD_TOOL_DEFINITIONS.filter(({ name }) => name !== 'sdd-jev-check'))} B with JEV off and ${bytes(SDD_TOOL_DEFINITIONS)} B with JEV on`);
  });

  it('has a changelog entry for a minor version under Unreleased', () => {
    const unreleased = read('CHANGELOG.md').split('## [Unreleased]')[1]!.split('## [7.1.0]')[0]!;
    expect(unreleased).toMatch(/Target release: `7\.2\.0`/);
    expect(unreleased).toContain('### Added');
    for (const term of ['sdd-review-round', 'sdd-gate', 'evidence.regressionCommand', 'codeReview.escalation', 'acceptance regression map']) expect(unreleased).toContain(term);
  });

  it('no longer says that status never writes spec.json', () => {
    const architecture = read('ARCHITECTURE.md');
    expect({ old: architecture.includes('Status never writes `spec.json`, and'), current: /one write for a gated feature/i.test(architecture) }).toEqual({ old: false, current: true });
  });
});
