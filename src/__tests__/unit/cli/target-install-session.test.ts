import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getTargetPolicy, ROLE_MODEL_ROUTES, type InstallTarget } from '../../../cli/install-target';
import { TargetInstallSession } from '../../../cli/tool-support/target-installer';
import { PreservingWriter } from '../../../cli/utils/preserving-writer';
import { SkillManager } from '../../../skills/SkillManager';

function sourceFile(root: string, relative: string, content: string): string {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

describe('TargetInstallSession', () => {
  let root: string;
  let sourceRoot: string;
  let skills: SkillManager;
  const filesOnly = (target: InstallTarget, writer = new PreservingWriter(root)) =>
    new TargetInstallSession(target, root, writer, 'lean', ['skills'], false);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-session-output-'));
    sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-session-source-'));
    sourceFile(sourceRoot, 'sdd-design/SKILL.md', '---\nname: sdd-design\ndescription: Design\n---\n\n# Design');
    sourceFile(sourceRoot, 'sdd-design/references/example.md', '# Example');
    skills = new SkillManager(sourceRoot);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(sourceRoot, { recursive: true, force: true });
  });

  it('reports a controlled missing-path error for registration-enabled sessions', async () => {
    const session = new TargetInstallSession('omp', root, new PreservingWriter(root), 'lean', ['skills']);
    const report = await session.complete();
    expect(report.failed).toHaveLength(1);
    expect(fs.existsSync(path.join(root, '.omp/mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, '.sdd-mcp/install-manifest.json'))).toBe(false);
  });

  it('reports the selected component when a files-only commit and its rollback fail', async () => {
    const writer = new PreservingWriter(root);
    const session = new TargetInstallSession('omp', root, writer, 'lean', ['agents'], false);
    await session.write('agents', 'planner', path.join(root, 'agents/planner.md'), '# Planner');
    jest.spyOn(writer, 'finalizeTarget').mockRejectedValue(new Error('commit failed'));
    jest.spyOn(writer, 'rollbackUncommitted').mockRejectedValue(new Error('rollback failed'));
    const report = await session.complete();
    expect(report.installed).toEqual([]);
    expect(report.failed).toEqual([
      { component: 'agents', name: 'rollback', path: writer.stateRoot, error: 'rollback failed' },
      { component: 'agents', name: 'sdd-mcp', path: writer.stateRoot, error: 'commit failed' },
    ]);
  });

  it('preserves user-edited Skills during files-only reruns', async () => {
    const first = filesOnly('omp');
    await first.copySkills(skills, 'skills');
    await first.complete();
    const file = path.join(root, 'skills/sdd-design/SKILL.md');
    fs.writeFileSync(file, '# User edit');
    const second = filesOnly('omp');
    await second.copySkills(skills, 'skills');
    const report = await second.complete();
    expect(report.conflicts).toEqual(expect.arrayContaining([expect.objectContaining({ path: file, reason: 'modified' })]));
    expect(fs.readFileSync(file, 'utf8')).toBe('# User edit');
  });

  it('preserves unknown concurrent Skills bytes when files-only commit fails', async () => {
    const session = filesOnly('omp');
    await session.copySkills(skills, 'skills');
    const file = path.join(root, 'skills/sdd-design/SKILL.md');
    fs.writeFileSync(file, '# Concurrent edit');
    const report = await session.complete();
    expect(report.failed).toHaveLength(1);
    expect(report.installed).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('# Concurrent edit');
    expect(fs.existsSync(path.join(root, 'skills/sdd-design/references/example.md'))).toBe(false);
  });

  it('commits Skills-only output without inspecting runtime configuration', async () => {
    const config = sourceFile(root, '.omp/mcp.json', '{ malformed runtime');
    const session = filesOnly('omp');
    await session.copySkills(skills, 'skills');
    const report = await session.complete();
    expect(report.failed).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'skills/sdd-design/SKILL.md'), 'utf8')).toContain('disable-model-invocation: true');
    expect(fs.readFileSync(config, 'utf8')).toBe('{ malformed runtime');
    expect(fs.existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
  });

  it('preserves existing root and runtime ownership in a files-only session', async () => {
    const writer = new PreservingWriter(root);
    const initial = new TargetInstallSession('omp', root, writer, 'lean', ['skills']);
    await initial.write('root', 'AGENTS.md', path.join(root, 'AGENTS.md'), '# Owned root');
    await initial.complete(getTargetPolicy('omp').defaultPaths);
    const manifestPath = path.join(root, '.sdd-mcp/install-manifest.json');
    const before = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const session = filesOnly('omp', writer);
    await session.copySkills(skills, 'skills');
    expect((await session.complete()).failed).toEqual([]);
    const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toBe('# Owned root');
    expect(after.targets.omp.registrations).toEqual(before.targets.omp.registrations);
    expect(after.targets.omp.files['AGENTS.md']).toEqual(before.targets.omp.files['AGENTS.md']);
  });

  it('rolls back uncommitted Skills without reporting them installed', async () => {
    const writer = new PreservingWriter(root);
    const session = filesOnly('omp', writer);
    await session.copySkills(skills, 'skills');
    sourceFile(root, '.sdd-mcp/install-manifest.json', '{ invalid manifest');
    const report = await session.complete();
    expect(report.failed).toHaveLength(1);
    expect(report.installed).toEqual([]);
    expect(fs.existsSync(path.join(root, 'skills/sdd-design/SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(root, '.omp/mcp.json'))).toBe(false);
  });

  describe('one skill directory shared by Codex and Antigravity', () => {
    const skill = 'skills/sdd-design/SKILL.md';
    const install = async (target: InstallTarget) => {
      const session = filesOnly(target);
      await session.copySkills(skills, 'skills');
      return session.complete();
    };

    it('upgrades a skill that only the other target installed', async () => {
      await install('codex');
      sourceFile(sourceRoot, 'sdd-design/SKILL.md', '---\nname: sdd-design\ndescription: Design\n---\n\n# Newer');
      const report = await install('antigravity');
      expect(report.conflicts).toEqual([]);
      expect(fs.readFileSync(path.join(root, skill), 'utf8')).toContain('# Newer');
      expect((await install('codex')).conflicts).toEqual([]);
    });

    it('preserves a user edit for both owners and keeps files that the other target still owns', async () => {
      await install('codex');
      await install('antigravity');
      fs.writeFileSync(path.join(root, skill), 'my edit');
      for (const target of ['antigravity', 'codex'] as const) {
        expect((await install(target)).conflicts).toEqual([expect.objectContaining({ reason: 'modified' })]);
      }
      const reference = path.join(root, 'skills/sdd-design/references/example.md');
      expect((await filesOnly('codex').complete()).failed).toEqual([]);
      expect(fs.existsSync(reference)).toBe(true);
      expect((await filesOnly('antigravity').complete()).failed).toEqual([]);
      expect(fs.existsSync(reference)).toBe(false);
      expect(fs.readFileSync(path.join(root, skill), 'utf8')).toBe('my edit');
    });
  });

  it('passes orchestratorConfig through copySkills and copySkillTree into rendered SKILL.md files', async () => {
    const session = filesOnly('codex');
    await session.copySkills(skills, 'skills', {
      ...ROLE_MODEL_ROUTES,
      architect: {
        ...ROLE_MODEL_ROUTES.architect,
        t3Code: { providerInstanceId: 'claudeAgent', model: 'claude-fable-5-2', dispatch: 'delegate', isolation: 'shared' },
      },
    }, {
      orchestrator: 'auto',
      approvalConsensus: {
        enabled: true,
        phases: ['design'],
        t3Code: [{ name: 'fable-5-2', providerInstanceId: 'claudeAgent', model: 'claude-fable-5-2' }],
      },
    });
    expect((await session.complete()).failed).toEqual([]);
    const rendered = fs.readFileSync(path.join(root, 'skills/sdd-design/SKILL.md'), 'utf8');
    expect(rendered).toContain('T3 Code (active overrides local');
    expect(rendered).toContain('Consensus (T3 Code active; else ignore):');
  });
});
