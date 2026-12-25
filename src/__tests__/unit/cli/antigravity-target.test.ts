import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { parse as parseYaml } from 'yaml';
import { AgentManager } from '../../../agents/AgentManager';
import { ContextManager } from '../../../contexts/ContextManager';
import { HookLoader } from '../../../hooks/HookLoader';
import { RulesManager } from '../../../rules/RulesManager';
import { SkillManager } from '../../../skills/SkillManager';
import { getTargetPolicy, type ComponentType } from '../../../cli/install-target';
import { installAntigravityTarget } from '../../../cli/tool-support/antigravity-target';
import { installClaudeCodeTarget } from '../../../cli/tool-support/claude-code';
import { installCodexTarget } from '../../../cli/tool-support/codex';
import { renderTargetRule, renderTargetSkill } from '../../../cli/tool-support/target-installer';

const SKILL = '.agents/skills/sdd-review/SKILL.md';

describe('native Antigravity target', () => {
  let root: string;
  const sources = {
    skillManager: new SkillManager(path.resolve('skills')),
    rulesManager: new RulesManager(path.resolve('rules')),
    contextManager: new ContextManager(path.resolve('contexts')),
    agentManager: new AgentManager(path.resolve('agents')),
    hookLoader: new HookLoader(path.resolve('hooks')),
    steeringSource: path.resolve('steering'),
  };
  const request = (target: 'antigravity' | 'codex' | 'claude-code', components: ComponentType[], skills?: string) => {
    const paths = { ...getTargetPolicy(target).defaultPaths };
    if (skills) paths.skills = skills;
    return { projectRoot: root, paths, components, sources };
  };
  const at = (file: string) => path.join(root, file);
  const frontmatter = (text: string) => parseYaml(text.split('---')[1]) as Record<string, unknown>;
  const editManifest = (edit: (manifest: any) => void) => {
    const file = at('.sdd-mcp/install-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit(manifest);
    fs.writeFileSync(file, JSON.stringify(manifest));
  };

  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-antigravity-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('writes the full native tree with an MCP entry that outlasts evidence commands', async () => {
    const report = await installAntigravityTarget(request('antigravity', ['skills', 'steering', 'agents', 'rules', 'contexts']));
    expect(report.failed).toEqual([]);
    expect(report.conflicts).toEqual([]);
    expect(JSON.parse(fs.readFileSync(at('.agents/mcp_config.json'), 'utf8')).mcpServers['sdd-mcp'])
      .toMatchObject({ command: 'npx', timeoutSeconds: 660 });
    expect(fs.readFileSync(at('.agents/AGENTS.md'), 'utf8')).toContain('`/sdd-requirements <feature-name>`');
    expect(fs.existsSync(at('AGENTS.md'))).toBe(false);
    expect(fs.existsSync(at('.agents/skills/sdd-review/agents/openai.yaml'))).toBe(false);
  });

  it('gives advisors read-only native tools and implementers write tools', async () => {
    await installAntigravityTarget(request('antigravity', ['agents']));
    const reviewer = frontmatter(fs.readFileSync(at('.agents/agents/reviewer.md'), 'utf8'));
    expect(reviewer).toMatchObject({ name: 'reviewer', model: 'inherit', mainAgent: false, subagent: true, tools: ['read_file'] });
    expect(frontmatter(fs.readFileSync(at('.agents/agents/implementer.md'), 'utf8')).tools)
      .toEqual(['read_file', 'edit_file', 'write_file', 'run_command', 'manage_task']);
  });

  it('renders glob rules as one string without braces', () => {
    const rule = frontmatter(renderTargetRule('antigravity', 'testing.md', '# Testing'));
    expect(rule.trigger).toBe('glob');
    expect(rule.globs).toContain('**/__tests__/**/*');
    expect(rule.globs).toContain('**/*.spec.tsx');
    expect(rule.globs).not.toMatch(/[{}]/);
  });

  it('renders every Skill byte-identically to Codex because the directory is shared', async () => {
    for (const skill of await sources.skillManager.listSkills()) {
      const source = fs.readFileSync(path.join(skill.path, 'SKILL.md'), 'utf8');
      expect(renderTargetSkill('antigravity', skill.name, source)).toBe(renderTargetSkill('codex', skill.name, source));
    }
  });

  it.each([['codex', 'antigravity'], ['antigravity', 'codex']] as const)('installs %s then %s without conflicts', async (first, second) => {
    const install = { codex: installCodexTarget, antigravity: installAntigravityTarget };
    await install[first](request(first, ['skills']));
    const report = await install[second](request(second, ['skills']));
    expect(report.failed).toEqual([]);
    expect(report.conflicts).toEqual([]);
  });

  it('upgrades a shared Skill that only the other target installed', async () => {
    await installCodexTarget(request('codex', ['skills']));
    const current = fs.readFileSync(at(SKILL), 'utf8');
    fs.writeFileSync(at(SKILL), 'older release');
    editManifest(manifest => {
      manifest.targets.codex.files[SKILL].sha256 = createHash('sha256').update('older release').digest('hex');
    });
    const report = await installAntigravityTarget(request('antigravity', ['skills']));
    expect(report.conflicts).toEqual([]);
    expect(fs.readFileSync(at(SKILL), 'utf8')).toBe(current);
  });

  it('still preserves a shared Skill that the user edited', async () => {
    await installCodexTarget(request('codex', ['skills']));
    fs.writeFileSync(at(SKILL), 'my edit');
    const report = await installAntigravityTarget(request('antigravity', ['skills']));
    expect(report.conflicts).toEqual([expect.objectContaining({ path: at(SKILL), reason: 'modified' })]);
    expect(fs.readFileSync(at(SKILL), 'utf8')).toBe('my edit');
  });

  it('keeps shared Skills when the other target moves its own copy', async () => {
    await installCodexTarget(request('codex', ['skills']));
    await installAntigravityTarget(request('antigravity', ['skills']));
    await installCodexTarget(request('codex', ['skills'], 'elsewhere/skills'));
    expect(fs.existsSync(at(SKILL))).toBe(true);
    await installAntigravityTarget(request('antigravity', ['skills'], 'other/skills'));
    expect(fs.existsSync(at(SKILL))).toBe(false);
  });

  it('keeps the other shared owner current after a single-target upgrade', async () => {
    await installCodexTarget(request('codex', ['skills']));
    await installAntigravityTarget(request('antigravity', ['skills']));
    fs.writeFileSync(at(SKILL), 'older release');
    editManifest(manifest => {
      const sha256 = createHash('sha256').update('older release').digest('hex');
      for (const target of ['codex', 'antigravity']) manifest.targets[target].files[SKILL].sha256 = sha256;
    });
    await installAntigravityTarget(request('antigravity', ['skills']));
    await installAntigravityTarget(request('antigravity', ['skills'], 'other/skills'));
    const report = await installCodexTarget(request('codex', ['skills'], 'third/skills'));
    expect(report.conflicts).toEqual([]);
    expect(fs.existsSync(at(SKILL))).toBe(false);
  });

  it('does not mark a user edit as installer-owned for the other shared owner', async () => {
    await installCodexTarget(request('codex', ['skills']));
    await installAntigravityTarget(request('antigravity', ['skills']));
    fs.writeFileSync(at(SKILL), 'my edit');
    await installAntigravityTarget(request('antigravity', ['skills']));
    const report = await installCodexTarget(request('codex', ['skills']));
    expect(report.conflicts).toEqual([expect.objectContaining({ path: at(SKILL), reason: 'modified' })]);
    expect(fs.readFileSync(at(SKILL), 'utf8')).toBe('my edit');
  });

  it.each([
    ['skills', '.claude/skills', '.claude/skills/sdd-review/SKILL.md'],
    ['rules', '.claude/rules', '.claude/rules/testing.md'],
  ] as const)('preserves incompatible Claude Code %s when a path override points at them', async (component, directory, file) => {
    await installClaudeCodeTarget(request('claude-code', [component]));
    const original = fs.readFileSync(at(file), 'utf8');
    const overridden = request('antigravity', [component]);
    overridden.paths[component] = directory;
    const report = await installAntigravityTarget(overridden);
    expect(report.conflicts).toContainEqual(expect.objectContaining({ path: at(file), reason: 'legacy-unmanaged' }));
    expect(fs.readFileSync(at(file), 'utf8')).toBe(original);

    // Identical files are recorded by both targets; moving away must not delete them.
    await installAntigravityTarget(request('antigravity', [component]));
    expect(fs.readFileSync(at(file), 'utf8')).toBe(original);
    if (component === 'skills') expect(fs.existsSync(at('.claude/skills/sdd-review/REFERENCE.md'))).toBe(true);
  });
});
