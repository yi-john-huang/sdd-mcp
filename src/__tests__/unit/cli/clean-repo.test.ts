import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import {
  assertCleanablePath,
  CleanRepoCLI,
  mainCleanRepo,
  renderCleanRepoReport,
  type CleanRepoReport,
} from '../../../cli/clean-repo';
import { CliUsageError, getTargetPolicy, INSTALL_TARGETS, type InstallTarget } from '../../../cli/install-target';
import { TargetInstallSession } from '../../../cli/tool-support/target-installer';
import { PreservingWriter } from '../../../cli/utils/preserving-writer';
import { withFilesystemLock } from '../../../utils/withFilesystemLock';

const sha = (content: string): string => crypto.createHash('sha256').update(content).digest('hex');
const MANIFEST = '.sdd-mcp/install-manifest.json';
const SERVER = { type: 'stdio', command: 'npx', args: ['-y', 'sdd-mcp-server@6.2.0'] };
const IGNORE_BLOCK = [
  '# BEGIN sdd-mcp generated agent files', '.agents/', '.claude/', '/.codex/', '.omp',
  '.sdd-mcp/', '.spec/reviews/', '.spec/specs/*/review/jev-review-*',
  '# END sdd-mcp generated agent files', '',
].join('\n');

describe('clean-repo', () => {
  let fixture: string;
  let root: string;
  let cli: CleanRepoCLI;

  const at = (relative: string): string => path.join(root, relative);
  const exists = (relative: string): boolean => fs.existsSync(at(relative));
  const read = (relative: string): string => fs.readFileSync(at(relative), 'utf8');
  const put = (relative: string, content: string): void => {
    fs.mkdirSync(path.dirname(at(relative)), { recursive: true });
    fs.writeFileSync(at(relative), content);
  };
  const dryRun = (): Promise<CleanRepoReport> => cli.run({ project: root, apply: false });
  const apply = (): Promise<CleanRepoReport> => cli.run({ project: root, apply: true });
  const reasonFor = (report: CleanRepoReport, relative: string): string | undefined =>
    report.preserved.find(entry => entry.path === relative)?.reason;
  /** Every path below a directory with its bytes or link target, to prove that nothing changed. */
  const snapshot = (directory = root): Record<string, string> => Object.fromEntries(
    (fs.readdirSync(directory, { recursive: true }) as string[]).sort().map(relative => {
      const file = path.join(directory, relative);
      const stats = fs.lstatSync(file);
      if (stats.isSymbolicLink()) return [relative, `-> ${fs.readlinkSync(file)}`];
      return [relative, stats.isDirectory() ? 'directory' : `${stats.mtimeMs}:${fs.readFileSync(file, 'base64')}`];
    }),
  );
  const writeManifest = (files: Record<string, { sha256: string; component: string }>, extra: object = {}): void => {
    put(MANIFEST, JSON.stringify({
      schemaVersion: 2,
      targets: { omp: { profile: 'lean', packageVersion: '5.0.0', rendererVersion: 5, files, registrations: [], ...extra } },
      shared: {},
    }));
  };

  /** A host environment that is independent from the machine that runs the tests. */
  const cliFor = (home: string, env: NodeJS.ProcessEnv = {}, ompDirectory?: string): CleanRepoCLI =>
    new CleanRepoCLI(() => home, {
      env,
      runOmpConfigPath: async () => {
        if (!ompDirectory) throw new Error('omp is not installed');
        return `${ompDirectory}\n`;
      },
    });

  /** Reproduce a v6 per-repository install through the real writer, including runtime registration. */
  async function installLegacy(target: InstallTarget): Promise<void> {
    const paths = getTargetPolicy(target).defaultPaths;
    const session = new TargetInstallSession(target, root, new PreservingWriter(root), 'full', ['skills', 'steering', 'rules', 'agents']);
    await session.write('skills', 'sdd-design', at(`${paths.skills}/sdd-design/SKILL.md`), 'shared skill\n');
    await session.write('skills', 'reference', at(`${paths.skills}/sdd-design/references/a.md`), 'reference\n');
    await session.write('rules', 'testing', at(`${paths.rules}/testing.md`), `${target} rule\n`);
    await session.write('agents', 'planner', at(`${paths.agents}/planner.${target === 'codex' ? 'toml' : 'md'}`), `${target} agent\n`);
    await session.write('steering', 'product.md', at('.spec/steering/product.md'), 'steering\n');
    await session.write('root', paths.rootGuidance, at(paths.rootGuidance), `${target} guidance\n`);
    const report = await session.complete(paths);
    expect(report.failed).toEqual([]);
  }

  beforeEach(() => {
    fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-clean-repo-')));
    root = path.join(fixture, 'project');
    fs.mkdirSync(root);
    cli = cliFor(path.join(fixture, 'home'));
  });

  afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

  describe('arguments', () => {
    it('defaults to a dry run of the current directory', () => {
      expect(cli.parseArgs([])).toEqual({ apply: false });
      expect(cli.parseArgs(['--dry-run'])).toEqual({ apply: false });
      expect(cli.parseArgs(['--apply', '--project', 'x'])).toEqual({ apply: true, project: 'x' });
    });

    it.each([
      [['--dry-run', '--apply']], [['--force']], [['x']], [['--project']], [['--project', '--apply']],
      [['--apply', '--apply']], [['--project', 'a', '--project', 'b']],
    ])('rejects %j', args => {
      expect(() => cli.parseArgs(args)).toThrow(CliUsageError);
    });

    it('rejects a missing project, a file, the home directory, and user-level setup directories', async () => {
      await expect(cli.run({ project: at('missing'), apply: true })).rejects.toBeInstanceOf(CliUsageError);
      put('file', '');
      await expect(cli.run({ project: at('file'), apply: true })).rejects.toBeInstanceOf(CliUsageError);
      await expect(cliFor(root).run({ project: root, apply: true })).rejects.toThrow('user-level');
      fs.mkdirSync(at('.codex/.sdd-mcp/global-runtime'), { recursive: true });
      await expect(apply()).rejects.toThrow('user-level');
    });

    it.each(['.spec', '.spec/specs/demo', '.git', '.git/subtree', '.sdd-mcp', '.sdd-mcp/backups/old'])('rejects --project inside %s', async directory => {
      put(`${directory}/.mcp.json`, JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
      await expect(cli.run({ project: at(directory), apply: true })).rejects.toBeInstanceOf(CliUsageError);
      expect(exists(`${directory}/.mcp.json`)).toBe(true);
    });

    it('rejects a .spec symlink whose real directory has another name', async () => {
      put('documents/a.md', 'a');
      fs.symlinkSync('documents', at('.spec'));
      await expect(cli.run({ project: at('.spec'), apply: true })).rejects.toBeInstanceOf(CliUsageError);
    });

    it.each([
      '.sdd-mcp/global-runtime', '.sdd-mcp/global-skills', '.sdd-mcp/global-agents',
      '.claude/.sdd-mcp/global-runtime', '.gemini/config/.sdd-mcp/global-agents',
    ])('rejects a project that holds %s', async state => {
      fs.mkdirSync(at(state), { recursive: true });
      await expect(apply()).rejects.toThrow('user-level');
    });

    describe('personal host directories without setup-global state', () => {
      const expectRejected = async (personal: string, env: NodeJS.ProcessEnv = {}, omp?: string): Promise<void> => {
        for (const project of [personal, path.join(personal, 'nested/project')]) {
          fs.mkdirSync(project, { recursive: true });
          await expect(cliFor(path.join(fixture, 'home'), env, omp).run({ project, apply: true })).rejects.toThrow('user-level');
        }
      };

      it.each(['.claude', '.codex', '.agents', '.gemini/config', '.omp/agent'])('rejects ~/%s and its descendants', async directory => {
        await expectRejected(path.join(fixture, 'home', directory));
      });

      it.each(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR'])('rejects the directory in %s', async variable => {
        await expectRejected(path.join(fixture, 'custom'), { [variable]: path.join(fixture, 'custom') });
        await expectRejected(path.join(fixture, 'home/tilde'), { [variable]: '~/tilde' });
      });

      it('rejects discovered and profile OMP agent directories', async () => {
        await expectRejected(path.join(fixture, 'omp-agent'), {}, path.join(fixture, 'omp-agent'));
        await expectRejected(path.join(fixture, 'home/.pi/profiles/work/agent'), { PI_CONFIG_DIR: '.pi', OMP_PROFILE: 'work' });
      });

      it('compares canonical paths when an ancestor is a symlink', async () => {
        fs.mkdirSync(path.join(fixture, 'dotfiles/claude/project'), { recursive: true });
        fs.mkdirSync(path.join(fixture, 'home'));
        fs.symlinkSync('../dotfiles/claude', path.join(fixture, 'home/.claude'));
        await expect(cli.run({ project: path.join(fixture, 'dotfiles/claude/project'), apply: true })).rejects.toThrow('user-level');
      });
    });
  });

  describe('protected paths', () => {
    it.each(['.spec', '.spec/specs/a/spec.json', '.SPEC/steering/a.md', 'a/../.spec/b', '.git/config', '..', '../outside', '/etc/passwd', '.'])(
      'rejects %s', candidate => {
        expect(() => assertCleanablePath(root, candidate)).toThrow();
      });

    it('never reads, changes, or deletes .spec even when a manifest claims its files', async () => {
      const files = ['steering/product.md', 'specs/a/spec.json', 'sdd-config.json', 'corrections.md', 'reviews/r.json'];
      for (const file of files) put(`.spec/${file}`, file);
      writeManifest(Object.fromEntries(files.map(file => [`.spec/${file}`, { sha256: sha(file), component: 'skills' }])));
      const before = snapshot(at('.spec'));
      const reads = jest.spyOn(fs.promises, 'readFile');
      try {
        const report = await apply();
        expect(report).toMatchObject({ deleted: [], edited: [], failed: [] });
        for (const file of files) expect(reasonFor(report, `.spec/${file}`)).toContain('protected path');
        expect(reads.mock.calls.filter(([file]) => String(file).includes('.spec'))).toEqual([]);
      } finally {
        reads.mockRestore();
      }
      expect(snapshot(at('.spec'))).toEqual(before);
    });

    it('never deletes a path outside the installer output, even with a matching manifest hash', async () => {
      const files: Array<[string, string]> = [
        ['src/code.ts', 'skills'], ['.sdd-mcp/backups/old/notes.txt', 'skills'], ['README.md', 'root'],
        ['.claude/settings.local.json', 'hooks'], ['.claude/skills/CLAUDE.md', 'root'], ['AGENTS.md', 'rules'], ['docs/steering.md', 'steering'],
        ['.omp/extensions/own-project.ts', 'skills'], ['.codex/agents/records.sqlite', 'agents'],
        ['.claude/agents/.spec/specs/test/notes.txt', 'agents'], ['.claude/hooks/.sdd-mcp/backups/notes.txt', 'hooks'],
      ];
      for (const [file] of files) put(file, 'content');
      put('.claude/skills/a/SKILL.md', 'content');
      writeManifest(Object.fromEntries([...files, ['.claude/skills/a/SKILL.md', 'skills']]
        .map(([file, component]) => [file, { sha256: sha('content'), component }])));
      for (const deleted of [['.claude/skills/a/SKILL.md'], []]) {
        const report = await apply();
        expect(report.deleted).toEqual(deleted);
        for (const [file] of files) {
          expect(read(file)).toBe('content');
          expect(reasonFor(report, file)).toContain('the manifest cannot make it deletable');
        }
        expect(reasonFor(report, '.sdd-mcp/backups')).toContain('installer backups');
      }
      for (const [file] of files) fs.unlinkSync(at(file));
      expect(await apply()).toMatchObject({ deleted: [MANIFEST], alreadyAbsent: expect.arrayContaining(files.map(([file]) => file)) });
    });

    it('preserves a personal host directory nested inside a repository', async () => {
      const personalOmp = at('.omp');
      put('.omp/mcp.json', JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
      put('.mcp.json', JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
      const nestedCli = cliFor(path.join(fixture, 'home'), { PI_CODING_AGENT_DIR: personalOmp });
      const planned = await nestedCli.run({ project: root, apply: false });
      expect(planned.deleted).toEqual(['.mcp.json']);
      expect(reasonFor(planned, '.omp/mcp.json')).toContain('user-level setup-global root');
      const applied = await nestedCli.run({ project: root, apply: true });
      expect(applied.deleted).toEqual(['.mcp.json']);
      expect(exists('.omp/mcp.json')).toBe(true);
    });
  });

  it('plans a full v6 cleanup without a mutation, then applies exactly that plan', async () => {
    for (const target of INSTALL_TARGETS) await installLegacy(target);
    put('.spec/specs/demo/spec.json', '{}');
    put('.gitignore', `node_modules/\n\n${IGNORE_BLOCK}`);
    put('src/index.ts', 'user code');
    put('.claude/settings.local.json', '{}');
    fs.mkdirSync(at('.agent'));
    fs.symlinkSync('../.claude/skills', at('.agent/workflows'));
    fs.symlinkSync('../.claude/rules', at('.agent/rules'));

    const before = snapshot();
    const planned = await dryRun();
    expect(snapshot()).toEqual(before);
    expect(planned.preserved).toEqual([]);
    expect(planned.deleted).toEqual(expect.arrayContaining([
      'AGENTS.md', 'CLAUDE.md', '.omp/AGENTS.md', '.agents/skills/sdd-design/SKILL.md', '.codex/agents/planner.toml',
      '.mcp.json', '.omp/mcp.json', '.agents/mcp_config.json', '.codex/config.toml', '.claude/settings.json',
      '.agent/workflows', '.agent/rules', MANIFEST,
    ]));

    const spec = snapshot(at('.spec'));
    const applied = await apply();
    expect(applied).toEqual({ ...planned, applied: true });
    expect(snapshot(at('.spec'))).toEqual(spec);
    expect(fs.readdirSync(root).sort()).toEqual(['.claude', '.gitignore', '.spec', 'src']);
    expect(fs.readdirSync(at('.claude'))).toEqual(['settings.local.json']);
    expect(read('.gitignore')).toBe([
      'node_modules/', '', '# BEGIN sdd-mcp generated agent files', '.claude/', '.spec/reviews/',
      '.spec/specs/*/review/jev-review-*', '# END sdd-mcp generated agent files', '',
    ].join('\n'));
    expect(applied.edited).toContainEqual({
      path: '.gitignore',
      detail: 'removed per-repository install directories from the sdd-mcp block (kept .claude/ for surviving files)',
    });

    const rerun = await apply();
    expect(rerun).toMatchObject({ deleted: [], edited: [], preserved: [], prunedDirectories: [], failed: [] });
    expect(renderCleanRepoReport(rerun)).toContain('Nothing to clean.');
  });

  describe('manifest-tracked files', () => {
    it('accepts schema v1, records absent files, and preserves user edits', async () => {
      put('.omp/skills/a/SKILL.md', 'owned');
      put('.omp/skills/b/SKILL.md', 'my edit');
      put(MANIFEST, JSON.stringify({
        schemaVersion: 1,
        targets: {
          omp: {
            profile: 'lean', packageVersion: '4.0.0', rendererVersion: 4,
            files: {
              '.omp/skills/a/SKILL.md': { sha256: sha('owned'), component: 'skills' },
              '.omp/skills/b/SKILL.md': { sha256: sha('owned'), component: 'skills' },
              '.omp/skills/c/SKILL.md': { sha256: sha('owned'), component: 'skills' },
            },
          },
        },
        shared: {},
      }));
      const report = await apply();
      expect(report.deleted).toEqual(['.omp/skills/a/SKILL.md']);
      expect(report.alreadyAbsent).toEqual(['.omp/skills/c/SKILL.md']);
      expect(report.preserved).toEqual([{ path: '.omp/skills/b/SKILL.md', reason: 'user-modified' }]);
      expect(report.prunedDirectories).toEqual(['.omp/skills/a']);
      const { files } = JSON.parse(read(MANIFEST)).targets.omp;
      expect(files).toEqual({ '.omp/skills/b/SKILL.md': { sha256: sha('owned'), component: 'skills' } });
      expect(read('.omp/skills/b/SKILL.md')).toBe('my edit');
      expect(renderCleanRepoReport(report)).toMatch(/Preserved \(user-modified\) \(1\)\n {2}\.omp\/skills\/b\/SKILL\.md/);

      const kept = snapshot();
      const rerun = await apply();
      expect(rerun).toMatchObject({ deleted: [], edited: [], failed: [] });
      expect(reasonFor(rerun, '.omp/skills/b/SKILL.md')).toBe('user-modified');
      expect(snapshot()).toEqual(kept);

      fs.unlinkSync(at('.omp/skills/b/SKILL.md'));
      expect((await apply()).deleted).toEqual([MANIFEST]);
      expect(fs.readdirSync(root)).toEqual([]);
    });

    it('deletes a shared file that matches any owning target', async () => {
      await installLegacy('codex');
      await installLegacy('antigravity');
      const manifest = JSON.parse(read(MANIFEST));
      const skill = '.agents/skills/sdd-design/SKILL.md';
      manifest.targets.codex.files[skill].sha256 = sha('older release');
      put(MANIFEST, JSON.stringify(manifest));
      expect((await apply()).deleted).toContain(skill);
    });

    it.each([
      ['malformed JSON', '{ private broken'],
      ['an unknown schema', '{"schemaVersion":9,"targets":{},"shared":{}}'],
      ['an escaping path', JSON.stringify({
        schemaVersion: 2, shared: {},
        targets: { omp: { profile: 'lean', packageVersion: '5.0.0', rendererVersion: 5, registrations: [], files: { '../outside.md': { sha256: sha('x'), component: 'skills' } } } },
      })],
    ])('keeps a manifest with %s, reports it, and still cleans the runtime', async (_case, content) => {
      fs.writeFileSync(path.join(fixture, 'outside.md'), 'x');
      put(MANIFEST, content);
      put('.omp/skills/a/SKILL.md', 'unknown owner');
      put('.mcp.json', JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
      const report = await apply();
      expect(report.deleted).toEqual(['.mcp.json']);
      expect(report.failed).toEqual([]);
      expect(reasonFor(report, MANIFEST)).toContain('unusable installer state');
      expect(renderCleanRepoReport(report)).not.toContain('private broken');
      expect(renderCleanRepoReport(report)).not.toContain('outside.md');
      expect(read(MANIFEST)).toBe(content);
      expect(exists('.omp/skills/a/SKILL.md')).toBe(true);
      expect(fs.readFileSync(path.join(fixture, 'outside.md'), 'utf8')).toBe('x');
    });

    it('does not follow symlinked files or directories', async () => {
      const outside = path.join(fixture, 'outside');
      fs.mkdirSync(path.join(outside, 'a'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'a/SKILL.md'), 'owned');
      fs.mkdirSync(at('.omp'));
      fs.symlinkSync(outside, at('.omp/skills'), 'dir');
      fs.symlinkSync(path.join(outside, 'a/SKILL.md'), at('CLAUDE.md'));
      writeManifest({
        '.omp/skills/a/SKILL.md': { sha256: sha('owned'), component: 'skills' },
        'CLAUDE.md': { sha256: sha('owned'), component: 'root' },
      });
      const report = await apply();
      expect(report.deleted).toEqual([]);
      expect(reasonFor(report, '.omp/skills/a/SKILL.md')).toContain('symlink');
      expect(reasonFor(report, 'CLAUDE.md')).toContain('symlink');
      expect(fs.readFileSync(path.join(outside, 'a/SKILL.md'), 'utf8')).toBe('owned');
      expect(fs.lstatSync(at('.omp/skills')).isSymbolicLink()).toBe(true);
    });

    it('preserves non-empty backups', async () => {
      writeManifest({});
      put('.sdd-mcp/backups/2026/omp/a.md', 'backup');
      const report = await apply();
      expect(report.deleted).toEqual([MANIFEST]);
      expect(reasonFor(report, '.sdd-mcp/backups')).toContain('backups');
      expect(read('.sdd-mcp/backups/2026/omp/a.md')).toBe('backup');
    });

    it('preserves a file that changes between the plan and its deletion', async () => {
      put('.omp/skills/a/SKILL.md', 'owned');
      writeManifest({ '.omp/skills/a/SKILL.md': { sha256: sha('owned'), component: 'skills' } });
      const target = at('.omp/skills/a/SKILL.md');
      const readFile = fs.promises.readFile.bind(fs.promises);
      let reads = 0;
      const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args: Parameters<typeof readFile>) => {
        if (String(args[0]) === target && ++reads === 2) fs.writeFileSync(target, 'late edit');
        return readFile(...args);
      });
      try {
        const report = await apply();
        expect(reasonFor(report, '.omp/skills/a/SKILL.md')).toBe('changed during cleanup');
      } finally {
        spy.mockRestore();
      }
      expect(read('.omp/skills/a/SKILL.md')).toBe('late edit');
    });

    it('preserves an unmodified Codex hook runner when a modified hooks.json still references it', async () => {
      const runner = '.codex/hooks/sdd-hook-runner.mjs';
      const hooks = '.codex/hooks.json';
      const modifiedHooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .codex/hooks/sdd-hook-runner.mjs session-start' }] }, { hooks: [{ type: 'command', command: 'echo mine' }] }] } });
      put(runner, '// runner');
      put(hooks, modifiedHooks);
      writeManifest({
        [runner]: { sha256: sha('// runner'), component: 'hooks' },
        [hooks]: { sha256: sha('{"hooks":{}}'), component: 'hooks' },
      });
      for (let run = 0; run < 2; run += 1) {
        const report = await apply();
        expect(report.deleted).toEqual([]);
        expect(reasonFor(report, hooks)).toBe('user-modified');
        expect(reasonFor(report, runner)).toContain('referenced by retained .codex/hooks.json');
        expect(read(runner)).toBe('// runner');
        expect(read(hooks)).toBe(modifiedHooks);
      }
      put(hooks, '{"hooks":{}}');
      expect((await apply()).deleted).toEqual(expect.arrayContaining([runner, hooks, MANIFEST]));
    });

    it('preserves the Codex hook runner when hooks.json references it via a JSON unicode escape', async () => {
      const runner = '.codex/hooks/sdd-hook-runner.mjs';
      const hooks = '.codex/hooks.json';
      const escapedHooks = '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"node .codex/hooks/sdd\\u002dhook-runner.mjs session-start"}]}]}}';
      put(runner, '// runner');
      put(hooks, escapedHooks);
      writeManifest({
        [runner]: { sha256: sha('// runner'), component: 'hooks' },
        [hooks]: { sha256: sha('{"hooks":{}}'), component: 'hooks' },
      });
      const report = await apply();
      expect(report.deleted).toEqual([]);
      expect(reasonFor(report, hooks)).toBe('user-modified');
      expect(reasonFor(report, runner)).toContain('referenced by retained .codex/hooks.json');
      expect(read(runner)).toBe('// runner');
      expect(read(hooks)).toBe(escapedHooks);
    });

    it('preserves the Codex hook runner when deleting hooks.json fails', async () => {
      const runner = '.codex/hooks/sdd-hook-runner.mjs';
      const hooks = '.codex/hooks.json';
      const originalHooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .codex/hooks/sdd-hook-runner.mjs session-start' }] }] } });
      put(runner, '// runner');
      put(hooks, originalHooks);
      writeManifest({
        [runner]: { sha256: sha('// runner'), component: 'hooks' },
        [hooks]: { sha256: sha(originalHooks), component: 'hooks' },
      });
      const unlink = fs.promises.unlink.bind(fs.promises);
      const spy = jest.spyOn(fs.promises, 'unlink').mockImplementation(async file => {
        if (String(file) === at(hooks)) throw new Error('EACCES');
        return unlink(file);
      });
      try {
        const report = await apply();
        expect(report.failed).toEqual([{ path: hooks, error: 'EACCES' }]);
        expect(report.deleted).toEqual([]);
        expect(reasonFor(report, runner)).toContain('referenced by retained .codex/hooks.json');
        expect(reasonFor(report, MANIFEST)).toContain('rerun');
        expect(read(runner)).toBe('// runner');
        expect(read(hooks)).toBe(originalHooks);
      } finally {
        spy.mockRestore();
      }
    });

    it('preserves the Codex hook runner when hooks.json is edited concurrently during cleanup', async () => {
      const runner = '.codex/hooks/sdd-hook-runner.mjs';
      const hooks = '.codex/hooks.json';
      const originalHooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .codex/hooks/sdd-hook-runner.mjs session-start' }] }] } });
      const concurrentHooks = '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"node .codex/hooks/sdd\\u002dhook-runner.mjs session-start"}]},{"hooks":[{"type":"command","command":"echo concurrent"}]}]}}';
      put(runner, '// runner');
      put(hooks, originalHooks);
      writeManifest({
        [runner]: { sha256: sha('// runner'), component: 'hooks' },
        [hooks]: { sha256: sha(originalHooks), component: 'hooks' },
      });
      const readFile = fs.promises.readFile.bind(fs.promises);
      let hooksReads = 0;
      const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args: Parameters<typeof readFile>) => {
        if (String(args[0]) === at(hooks) && ++hooksReads === 2) fs.writeFileSync(at(hooks), concurrentHooks);
        return readFile(...args);
      });
      try {
        const report = await apply();
        expect(report.deleted).toEqual([]);
        expect(report.failed).toEqual([]);
        expect(reasonFor(report, hooks)).toBe('changed during cleanup');
        expect(reasonFor(report, runner)).toContain('referenced by retained .codex/hooks.json');
        expect(read(runner)).toBe('// runner');
        expect(read(hooks)).toBe(concurrentHooks);
        expect(exists(MANIFEST)).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it('preserves the Codex hook runner when hooks.json is recreated during the runner second read', async () => {
      const runner = '.codex/hooks/sdd-hook-runner.mjs';
      const hooks = '.codex/hooks.json';
      const originalHooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .codex/hooks/sdd-hook-runner.mjs session-start' }] }] } });
      const recreatedHooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .codex/hooks/sdd-hook-runner.mjs session-start' }] }, { hooks: [{ type: 'command', command: 'echo recreated' }] }] } });
      put(runner, '// runner');
      put(hooks, originalHooks);
      writeManifest({
        [runner]: { sha256: sha('// runner'), component: 'hooks' },
        [hooks]: { sha256: sha(originalHooks), component: 'hooks' },
      });
      const readFile = fs.promises.readFile.bind(fs.promises);
      let runnerReads = 0;
      const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args: Parameters<typeof readFile>) => {
        if (String(args[0]) === at(runner) && ++runnerReads === 2) put(hooks, recreatedHooks);
        return readFile(...args);
      });
      try {
        const report = await apply();
        expect(report.failed).toEqual([]);
        expect(report.deleted).toEqual([hooks]);
        expect(reasonFor(report, runner)).toContain('referenced by retained .codex/hooks.json');
        expect(read(runner)).toBe('// runner');
        expect(read(hooks)).toBe(recreatedHooks);
        expect(JSON.parse(read(MANIFEST)).targets.omp.files).toEqual({
          [runner]: { sha256: sha('// runner'), component: 'hooks' },
        });
      } finally {
        spy.mockRestore();
      }
    });

    it('preserves the Codex hook runner when hooks.json is recreated during the lock check', async () => {
      const runner = '.codex/hooks/sdd-hook-runner.mjs';
      const hooks = '.codex/hooks.json';
      const originalHooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .codex/hooks/sdd-hook-runner.mjs session-start' }] }] } });
      const recreatedHooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .codex/hooks/sdd-hook-runner.mjs session-start' }] }, { hooks: [{ type: 'command', command: 'echo recreated' }] }] } });
      put(runner, '// runner');
      put(hooks, originalHooks);
      writeManifest({
        [runner]: { sha256: sha('// runner'), component: 'hooks' },
        [hooks]: { sha256: sha(originalHooks), component: 'hooks' },
      });
      const open = fs.promises.open.bind(fs.promises);
      let triggered = false;
      const spy = jest.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
        if (!triggered && String(args[0]) === at('.sdd-mcp/install.lock') && !exists(hooks)) {
          triggered = true;
          put(hooks, recreatedHooks);
        }
        return open(...args);
      });
      try {
        const report = await apply();
        expect(triggered).toBe(true);
        expect(report.failed).toEqual([]);
        expect(report.deleted).toEqual([hooks]);
        expect(reasonFor(report, runner)).toContain('referenced by retained .codex/hooks.json');
        expect(read(runner)).toBe('// runner');
        expect(read(hooks)).toBe(recreatedHooks);
        expect(JSON.parse(read(MANIFEST)).targets.omp.files).toEqual({
          [runner]: { sha256: sha('// runner'), component: 'hooks' },
        });
      } finally {
        spy.mockRestore();
      }
    });

    it('preserves the Codex hook runner when it is edited during the hooks.json reference check', async () => {
      const runner = '.codex/hooks/sdd-hook-runner.mjs';
      const hooks = '.codex/hooks.json';
      const modifiedHooks = '{"hooks":{"SessionStart":[]}}';
      put(runner, '// runner');
      put(hooks, modifiedHooks);
      writeManifest({
        [runner]: { sha256: sha('// runner'), component: 'hooks' },
        [hooks]: { sha256: sha('{"hooks":{}}'), component: 'hooks' },
      });
      const realFs = jest.requireActual<typeof import('fs')>('fs');
      const readFileSync = realFs.readFileSync.bind(realFs);
      let hooksSyncReads = 0;
      let triggered = false;
      const spy = jest.spyOn(realFs, 'readFileSync').mockImplementation((...args: Parameters<typeof readFileSync>) => {
        if (String(args[0]) === at(hooks) && ++hooksSyncReads === 2) {
          triggered = true;
          fs.writeFileSync(at(runner), '// late edit');
        }
        return readFileSync(...args);
      });
      try {
        const report = await apply();
        expect(triggered).toBe(true);
        expect(report.failed).toEqual([]);
        expect(report.deleted).toEqual([]);
        expect(reasonFor(report, runner)).toBe('changed during cleanup');
        expect(read(runner)).toBe('// late edit');
        expect(JSON.parse(read(MANIFEST)).targets.omp.files).toMatchObject({
          [runner]: { sha256: sha('// runner'), component: 'hooks' },
        });
      } finally {
        spy.mockRestore();
      }
    });

    it('continues after an I/O failure, keeps the manifest, and finishes on a rerun', async () => {
      put('.omp/skills/a/SKILL.md', 'owned');
      put('.omp/skills/b/SKILL.md', 'owned');
      writeManifest(Object.fromEntries(['a', 'b'].map(name => [`.omp/skills/${name}/SKILL.md`, { sha256: sha('owned'), component: 'skills' }])));
      const unlink = fs.promises.unlink.bind(fs.promises);
      const spy = jest.spyOn(fs.promises, 'unlink').mockImplementation(async file => {
        if (String(file) === at('.omp/skills/a/SKILL.md')) throw new Error('EACCES');
        return unlink(file);
      });
      try {
        const report = await apply();
        expect(report.failed).toEqual([{ path: '.omp/skills/a/SKILL.md', error: 'EACCES' }]);
        expect(report.deleted).toEqual(['.omp/skills/b/SKILL.md']);
        expect(reasonFor(report, MANIFEST)).toContain('rerun');
      } finally {
        spy.mockRestore();
      }
      expect((await apply()).deleted).toEqual(['.omp/skills/a/SKILL.md', MANIFEST]);
      expect(fs.readdirSync(root)).toEqual([]);
    });
  });

  describe('installer lock', () => {
    const lock = '.sdd-mcp/install.lock';
    beforeEach(() => {
      put('.omp/skills/a/SKILL.md', 'owned');
      writeManifest({ '.omp/skills/a/SKILL.md': { sha256: sha('owned'), component: 'skills' } });
    });

    it('refuses to apply while another holder has the lock, and leaves that lock intact', async () => {
      await withFilesystemLock(at(lock), async lease => {
        const before = snapshot();
        await expect(apply()).rejects.toThrow(/install\.lock is held .* nothing was changed/);
        await lease.assertHeld();
        expect(snapshot()).toEqual(before);
      });
      expect((await apply()).deleted).toEqual(['.omp/skills/a/SKILL.md', MANIFEST]);
      expect(fs.readdirSync(root)).toEqual([]);
    });

    it('never removes a lock file that it cannot attribute to a dead process', async () => {
      put(lock, 'unknown');
      await expect(apply()).rejects.toThrow('held');
      expect(read(lock)).toBe('unknown');
      expect(exists('.omp/skills/a/SKILL.md')).toBe(true);
    });

    it('neither creates nor touches a lock file during a dry run', async () => {
      const link = jest.spyOn(fs.promises, 'link');
      try {
        await dryRun();
        expect(link).not.toHaveBeenCalled();
        expect(exists(lock)).toBe(false);
        put(lock, 'unknown');
        const before = snapshot();
        expect(reasonFor(await dryRun(), lock)).toContain('installer lock');
        expect(snapshot()).toEqual(before);
        fs.unlinkSync(at(lock));
        await apply();
        expect(link).toHaveBeenCalled();
      } finally {
        link.mockRestore();
      }
    });

    it('stops before the next change when it loses the lock', async () => {
      const readFile = fs.promises.readFile.bind(fs.promises);
      let reads = 0;
      const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args: Parameters<typeof readFile>) => {
        if (String(args[0]) === at('.omp/skills/a/SKILL.md') && ++reads === 2) fs.writeFileSync(at(lock), 'taken');
        return readFile(...args);
      });
      try {
        await expect(apply()).rejects.toThrow('ownership was lost');
      } finally {
        spy.mockRestore();
      }
      expect(read('.omp/skills/a/SKILL.md')).toBe('owned');
      expect(read(lock)).toBe('taken');
    });
  });

  describe.each(['.mcp.json', '.omp/mcp.json', '.agents/mcp_config.json'])('JSONC runtime config %s', config => {
    it('removes only the SDD server and keeps every comment and other server', async () => {
      put(config, [
        '{', '  // user servers', '  "mcpServers": {', '    // before', '    "first": { "command": "a" },', '    // ours',
        '    "sdd-mcp": { "command": "npx", "args": ["-y", "sdd-mcp-server@latest"] }, // trailing', '    // after',
        '    "last": { "command": "b" }', '  },', '  "other": true', '}', '',
      ].join('\n'));
      const report = await apply();
      expect(report.edited).toEqual([{ path: config, detail: 'removed mcpServers["sdd-mcp"]' }]);
      const text = read(config);
      for (const comment of ['// user servers', '// before', '// ours', '// trailing', '// after']) expect(text).toContain(comment);
      const errors: never[] = [];
      expect(parseJsonc(text, errors)).toEqual({ mcpServers: { first: { command: 'a' }, last: { command: 'b' } }, other: true });
      expect(errors).toEqual([]);
    });

    it.each([
      ['a versioned npx package', { command: 'npx', args: ['sdd-mcp-server@5.0.0'] }],
      ['npx.cmd', { command: 'npx.cmd', args: ['-y', 'sdd-mcp-server'] }],
      ['a cmd wrapper', { command: 'cmd', args: ['/c', 'npx', '-y', 'sdd-mcp-server@latest'] }],
      ['the bare package binary', { command: 'sdd-mcp-server' }],
    ])('recognizes %s and deletes a config that becomes trivial', async (_case, entry) => {
      put(config, JSON.stringify({ mcpServers: { 'sdd-mcp': entry } }));
      expect((await apply()).deleted).toEqual([config]);
      expect(exists(config)).toBe(false);
    });

    it.each([
      ['a custom mcp-server.js path via node', { command: 'node', args: ['/home/me/work/other/mcp-server.js'] }],
      ['a custom mcp-server.js executable', { command: '/home/me/work/other/mcp-server.js' }],
      ['a local sdd-entry.js path via node', { command: 'node', args: ['/opt/sdd/sdd-entry.js'] }],
      ['an explicit binary path', { command: '/usr/bin/sdd-mcp-server' }],
      ['a custom npx launcher path', { command: './tools/npx', args: ['-y', 'sdd-mcp-server'] }],
      ['a custom cmd launcher path', { command: './tools/cmd', args: ['/c', 'npx', '-y', 'sdd-mcp-server'] }],
      ['a Windows npx path', { command: 'C:\\node\\npx.cmd', args: ['-y', 'sdd-mcp-server'] }],
      ['a custom package dist-tag', { command: 'npx', args: ['-y', 'sdd-mcp-server@custom-build'] }],
    ])('preserves manifest-less %s', async (_case, entry) => {
      const content = JSON.stringify({ mcpServers: { 'sdd-mcp': entry } });
      put(config, content);
      expect(reasonFor(await apply(), config)).toContain('does not run sdd-mcp-server');
      expect(read(config)).toBe(content);
    });

    it('keeps an otherwise empty config that holds a comment', async () => {
      put(config, `{\n  // keep me\n  "mcpServers": { "sdd-mcp": ${JSON.stringify(SERVER)} }\n}\n`);
      await apply();
      expect(read(config)).toContain('// keep me');
      expect(parseJsonc(read(config))).toEqual({ mcpServers: {} });
    });

    it.each([
      ['env', { env: { SDD_JEV_API_KEY: 'secret-value' } }],
      ['cwd', { cwd: '/secret-value' }],
      ['type', { type: 'secret-value' }],
      ['timeoutSeconds', { timeoutSeconds: 'secret-value' }],
    ])('preserves an entry without a manifest record when the user set %s, and never prints the value', async (key, custom) => {
      const content = JSON.stringify({ mcpServers: { 'sdd-mcp': { ...SERVER, ...custom } } });
      put(config, content);
      for (let run = 0; run < 2; run += 1) {
        const report = await apply();
        expect(reasonFor(report, config)).toContain(`was modified: ${key}`);
        expect(renderCleanRepoReport(report)).not.toContain('secret-value');
        expect(read(config)).toBe(content);
      }
    });

    it('preserves extra command arguments', async () => {
      const content = JSON.stringify({ mcpServers: { 'sdd-mcp': { ...SERVER, args: [...SERVER.args, '--mine'] } } });
      put(config, content);
      await apply();
      expect(read(config)).toBe(content);
    });

    it.each([
      ['trailing --yes', ['-y', 'sdd-mcp-server', '--yes']],
      ['repeated -y', ['-y', '-y', 'sdd-mcp-server']],
    ])('preserves manifest-less entries with %s', async (_case, args) => {
      const content = JSON.stringify({ mcpServers: { 'sdd-mcp': { command: 'npx', args } } });
      put(config, content);
      expect(reasonFor(await apply(), config)).toContain('does not run sdd-mcp-server');
      expect(read(config)).toBe(content);
    });

    it('preserves an entry with duplicate keys even when the last value matches a manifest hash', async () => {
      const raw = '{ "mcpServers": { "sdd-mcp": { "command": "my-launcher", "command": "npx", "args": ["-y", "sdd-mcp-server@6.2.0"] } } }';
      put(config, raw);
      const manifestHash = sha(JSON.stringify({ args: ['-y', 'sdd-mcp-server@6.2.0'], command: 'npx' }));
      writeManifest({}, { registrations: [{ path: config, serverName: 'sdd-mcp', entrySemanticSha256: manifestHash }] });
      expect(reasonFor(await apply(), config)).toContain('Duplicate JSONC property');
      expect(read(config)).toBe(raw);
      fs.unlinkSync(at(MANIFEST));
      expect(reasonFor(await apply(), config)).toContain('Duplicate JSONC property');
      expect(read(config)).toBe(raw);
    });

    it('preserves manifest-less Antigravity entries with a non-generated timeoutSeconds', async () => {
      if (config !== '.agents/mcp_config.json') return;
      const custom = JSON.stringify({ mcpServers: { 'sdd-mcp': { ...SERVER, timeoutSeconds: 9876 } } });
      put(config, custom);
      expect(reasonFor(await apply(), config)).toContain('was modified: timeoutSeconds');
      expect(read(config)).toBe(custom);
      put(config, JSON.stringify({ mcpServers: { 'sdd-mcp': { ...SERVER, timeoutSeconds: 660 } } }));
      expect((await apply()).deleted).toEqual([config]);
    });

    it.each([
      ['in the value', '"sdd-mcp": { "command": "npx", /* mine */ "args": ["-y", "sdd-mcp-server"] }'],
      ['between key and value', '"sdd-mcp": /* mine */ { "command": "npx", "args": ["-y", "sdd-mcp-server"] }'],
    ])('preserves an entry with a comment %s', async (_case, entry) => {
      const content = `{ "mcpServers": { ${entry} } }`;
      put(config, content);
      expect(reasonFor(await apply(), config)).toContain('contains a comment');
      expect(read(config)).toBe(content);
    });

    it.each([
      ['another command', JSON.stringify({ mcpServers: { 'sdd-mcp': { command: 'private', args: ['sdd-mcp-server'] } } }), 'does not run sdd-mcp-server'],
      ['malformed JSONC', '{ "mcpServers": ', 'malformed'],
      ['duplicate servers', '{"mcpServers":{"sdd-mcp":{"command":"npx","args":["sdd-mcp-server"]}},"mcpServers":{}}', 'ambiguous'],
    ])('preserves %s byte for byte', async (_case, content, reason) => {
      put(config, content);
      const report = await apply();
      expect(reasonFor(report, config)).toContain(reason);
      expect(report.failed).toEqual([]);
      expect(read(config)).toBe(content);
    });

    it.each(['', '{}', '{"mcpServers":{}}', '{"mcpServers":{"other":{"command":"x"}}}'])('ignores %j without an SDD entry', async content => {
      put(config, content);
      expect(await apply()).toMatchObject({ deleted: [], edited: [], preserved: [] });
      expect(read(config)).toBe(content);
    });
  });

  it('removes a manifest-owned JSON entry even when its command is not recognized', async () => {
    const entry = { command: 'legacy-launcher' };
    put('.omp/mcp.json', JSON.stringify({ mcpServers: { 'sdd-mcp': entry } }));
    writeManifest({}, {
      registrations: [{ path: '.omp/mcp.json', serverName: 'sdd-mcp', entrySemanticSha256: sha(JSON.stringify(entry)) }],
    });
    expect((await apply()).deleted).toContain('.omp/mcp.json');
  });

  describe('manifest-registered JSONC server', () => {
    const configs: Array<[InstallTarget, string]> = [['claude-code', '.mcp.json'], ['omp', '.omp/mcp.json'], ['antigravity', '.agents/mcp_config.json']];

    it.each(configs)('preserves an added env object for %s on every run', async (target, config) => {
      await installLegacy(target);
      const value = JSON.parse(read(config));
      value.mcpServers['sdd-mcp'].env = { TOKEN: 'secret-value' };
      const edited = JSON.stringify(value);
      put(config, edited);
      for (let run = 0; run < 2; run += 1) {
        const report = await apply();
        expect(reasonFor(report, config)).toContain('modified after its installation');
        expect(renderCleanRepoReport(report)).not.toContain('secret-value');
        expect(read(config)).toBe(edited);
        expect(JSON.parse(read(MANIFEST)).targets[target]).toMatchObject({ files: {}, registrations: [{ path: config }] });
      }
    });

    it.each(configs)('preserves an embedded comment for %s on every run', async (target, config) => {
      await installLegacy(target);
      const edited = read(config).replace('"command"', '// pinned for CI\n      "command"');
      put(config, edited);
      for (let run = 0; run < 2; run += 1) {
        expect(reasonFor(await apply(), config)).toContain('contains a comment');
        expect(read(config)).toBe(edited);
      }
    });

    it.each(configs)('keeps the file for a comment outside the %s entry', async (target, config) => {
      await installLegacy(target);
      put(config, `// team notes\n${read(config)}`);
      const report = await apply();
      expect(report.edited.map(entry => entry.path)).toContain(config);
      expect(read(config)).toContain('// team notes');
      expect(parseJsonc(read(config))).toEqual({ mcpServers: {} });
      expect(exists(MANIFEST)).toBe(false);
    });
  });

  it('reports a registration for an unknown config file and keeps its record', async () => {
    put('src/config.json', JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
    writeManifest({}, { registrations: [{ path: 'src/config.json', serverName: 'sdd-mcp', entrySemanticSha256: sha('x') }] });
    const report = await apply();
    expect(report).toMatchObject({ deleted: [], edited: [] });
    expect(reasonFor(report, 'src/config.json')).toContain('not a recognized');
  });

  describe('Codex config', () => {
    const config = '.codex/config.toml';
    const block = '# >>> sdd-mcp managed runtime\n[mcp_servers.\'sdd-mcp\']\ncommand = "npx"\nargs = ["-y", "sdd-mcp-server@6.2.0"]\n# <<< sdd-mcp managed runtime\n';

    it('restores the exact user bytes around an owned region', async () => {
      const user = '# mine\nmodel = "gpt"\n\n[mcp_servers.other]\ncommand = "x"\n';
      put(config, user);
      await installLegacy('codex');
      expect(read(config)).not.toBe(user);
      const report = await apply();
      expect(report.edited).toEqual([{ path: config, detail: "removed [mcp_servers.'sdd-mcp']" }]);
      expect(read(config)).toBe(user);
    });

    it('strips an SDD-only region without a manifest and keeps the settings after it', async () => {
      put(config, `model = "gpt"\n\n${block}\n[profiles.x]\nmodel = "y"\n`);
      await apply();
      expect(parseToml(read(config))).toEqual({ model: 'gpt', profiles: { x: { model: 'y' } } });
      put(config, block);
      expect((await apply()).deleted).toEqual([config]);
    });

    it.each([
      ['an unmarked entry', '[mcp_servers.sdd-mcp]\ncommand = "npx"\nargs = ["sdd-mcp-server"]\n', 'outside'],
      ['a partial marker', block.replace('# <<< sdd-mcp managed runtime\n', ''), 'malformed'],
      ['repeated markers', `${block}${block.replace("'sdd-mcp'", "'b'")}`, 'malformed'],
      ['malformed TOML', '[broken\n', 'malformed'],
      ['a region with another server', block.replace('# <<<', '[mcp_servers.mine]\ncommand = "x"\n# <<<'), 'modified'],
      ['required = false', block.replace('# <<<', 'required = false\n# <<<'), 'modified'],
      ['another approval mode', block.replace('# <<<', 'default_tools_approval_mode = "prompt"\n# <<<'), 'modified'],
      ['another startup timeout', block.replace('# <<<', 'startup_timeout_sec = 90\n# <<<'), 'modified'],
      ['a non-generated tool timeout', block.replace('# <<<', 'tool_timeout_sec = 12\n# <<<'), 'modified'],
      ['a text tool timeout', block.replace('# <<<', 'tool_timeout_sec = "9"\n# <<<'), 'modified'],
      ['an extra setting', block.replace('# <<<', 'enabled = false\n# <<<'), 'modified'],
      ['an extra table', block.replace('# <<<', "[mcp_servers.'sdd-mcp'.env]\nA = \"b\"\n# <<<"), 'modified'],
      ['a comment in the region', block.replace('# <<<', '# mine\n# <<<'), 'modified'],
      ['a wrapped command', block.replace('"npx"', '"cmd"').replace('["-y"', '["/c", "npx", "-y"'), 'modified'],
      ['a region with another command', block.replace('"npx"', '"private"').replace('sdd-mcp-server@6.2.0', 'x'), 'modified'],
      ['trailing --yes', block.replace('["-y", "sdd-mcp-server@6.2.0"]', '["-y", "sdd-mcp-server", "--yes"]'), 'modified'],
      ['repeated -y', block.replace('["-y", "sdd-mcp-server@6.2.0"]', '["-y", "-y", "sdd-mcp-server"]'), 'modified'],
      ['a custom package dist-tag', block.replace('sdd-mcp-server@6.2.0', 'sdd-mcp-server@custom-build'), 'modified'],
      ['settings that depend on the entry', `${block}[mcp_servers.sdd-mcp.env]\nA = "b"\n`, 'depend on'],
      ['bare keys that continue the entry', `${block}startup_timeout_sec = 5\n`, 'depend on'],
    ])('preserves %s byte for byte', async (_case, content, reason) => {
      put(config, content);
      const report = await apply();
      expect(reasonFor(report, config)).toContain(reason);
      expect(read(config)).toBe(content);
    });

    it('strips the complete generated region without a manifest', async () => {
      await installLegacy('codex');
      fs.unlinkSync(at(MANIFEST));
      expect((await apply()).deleted).toContain(config);
    });

    it('preserves a region that differs from the manifest on every run', async () => {
      await installLegacy('codex');
      const edited = read(config).replace('required = true', 'required = false');
      put(config, edited);
      for (let run = 0; run < 3; run += 1) {
        // The last run has no manifest: the edited region must not look like a generated one either.
        if (run === 2) fs.unlinkSync(at(MANIFEST));
        const report = await apply();
        expect(reasonFor(report, config)).toContain('modified');
        expect(read(config)).toBe(edited);
        if (run < 2) expect(JSON.parse(read(MANIFEST)).targets.codex.registrations).toHaveLength(1);
      }
    });
  });

  describe('Claude settings', () => {
    const settings = '.claude/settings.json';

    it('removes only the SDD permission and keeps other settings and comments', async () => {
      put(settings, '{\n  // policy\n  "permissions": {\n    "allow": ["Bash(npm test)", "mcp__sdd-mcp__*"],\n    "deny": ["Read(.env)"]\n  },\n  "hooks": {}\n}\n');
      const report = await apply();
      expect(report.edited).toHaveLength(1);
      expect(read(settings)).toContain('// policy');
      expect(parseJsonc(read(settings))).toEqual({ permissions: { allow: ['Bash(npm test)'], deny: ['Read(.env)'] }, hooks: {} });
    });

    it('prunes emptied permission containers and deletes a trivial file', async () => {
      put(settings, '{\n  "model": "opus",\n  "permissions": { "allow": ["mcp__sdd-mcp__*"] }\n}\n');
      await apply();
      expect(parseJsonc(read(settings))).toEqual({ model: 'opus' });
      put(settings, '{ "permissions": { "allow": ["mcp__sdd-mcp__*"] } }');
      expect(await apply()).toMatchObject({ deleted: [settings], prunedDirectories: ['.claude'] });
    });

    it.each([
      '{ // mine\n "permissions": { "allow": ["mcp__sdd-mcp__*"] } }',
      '{ "permissions": /* mine */ { "allow": ["mcp__sdd-mcp__*"] } }',
      '{ "permissions": { "allow": /* mine */ ["mcp__sdd-mcp__*"] } }',
      '{ "permissions": { "allow": ["mcp__sdd-mcp__*" /* mine */] } }',
    ])('keeps the file and the comment in %j', async content => {
      put(settings, content);
      expect((await apply()).deleted).toEqual([]);
      expect(read(settings)).toContain('mine');
      expect(read(settings)).not.toContain('mcp__sdd-mcp__');
    });

    it.each(['{ broken', '{"permissions":{"allow":["Read"]}}', '{"permissions":{"allow":[]}}'])('keeps %j unchanged', async content => {
      put(settings, content);
      const report = await apply();
      expect(report.edited).toEqual([]);
      expect(report.deleted).toEqual([]);
      expect(Boolean(reasonFor(report, settings))).toBe(content === '{ broken');
      expect(read(settings)).toBe(content);
    });
  });

  describe('.gitignore', () => {
    it('keeps user lines, sidecar rules, and CRLF, and still ignores only code-review sidecars', async () => {
      put('.gitignore', `.claude/\n${IGNORE_BLOCK.replace('.spec/reviews/', 'my-line\n!.claude/keep\n.spec/reviews/')}tail\n`.replace(/\n/g, '\r\n'));
      await apply();
      expect(read('.gitignore').split('\r\n')).toEqual([
        '.claude/', '# BEGIN sdd-mcp generated agent files', 'my-line', '!.claude/keep', '.spec/reviews/',
        '.spec/specs/*/review/jev-review-*', '# END sdd-mcp generated agent files', 'tail', '',
      ]);
      put('.gitignore', IGNORE_BLOCK);
      await apply();
      execFileSync('git', ['init', '-q'], { cwd: root });
      const ignored = (file: string): boolean => {
        try {
          execFileSync('git', ['check-ignore', '-q', file], { cwd: root });
          return true;
        } catch {
          return false;
        }
      };
      expect(ignored('.spec/reviews/jev-review-security-a.json')).toBe(true);
      expect(ignored('.spec/specs/demo/review/jev-review-principles-a.json')).toBe(true);
      expect(ignored('.spec/specs/demo/review/jev-design-r1.json')).toBe(false);
      expect(ignored('.claude/skills/x')).toBe(false);
    });

    it('removes the markers only when the block becomes empty', async () => {
      put('.gitignore', 'dist/\n\n# BEGIN sdd-mcp generated agent files\n.claude/\n.sdd-mcp/\n# END sdd-mcp generated agent files\n');
      await apply();
      expect(read('.gitignore')).toBe('dist/\n');
    });

    it('keeps directory ignores while local files, backups, or modified files survive, then removes them once gone', async () => {
      put('.gitignore', IGNORE_BLOCK);
      put('.claude/settings.local.json', '{}');
      put('.sdd-mcp/backups/2026/old.md', 'backup');
      put('.omp/skills/a/SKILL.md', 'user edited');
      writeManifest({ '.omp/skills/a/SKILL.md': { sha256: sha('owned'), component: 'skills' } });

      const first = await apply();
      expect(first.edited).toContainEqual({
        path: '.gitignore',
        detail: 'removed per-repository install directories from the sdd-mcp block (kept .claude/, .omp/, .sdd-mcp/ for surviving files)',
      });
      execFileSync('git', ['init', '-q'], { cwd: root });
      const ignored = (file: string): boolean => {
        try {
          execFileSync('git', ['check-ignore', '-q', file], { cwd: root });
          return true;
        } catch {
          return false;
        }
      };
      expect(ignored('.claude/settings.local.json')).toBe(true);
      expect(ignored('.sdd-mcp/backups/2026/old.md')).toBe(true);
      expect(ignored('.omp/skills/a/SKILL.md')).toBe(true);
      expect(ignored('.agents/skills/x')).toBe(false);
      expect(ignored('.codex/config.toml')).toBe(false);

      fs.rmSync(at('.claude'), { recursive: true, force: true });
      fs.rmSync(at('.sdd-mcp/backups'), { recursive: true, force: true });
      fs.rmSync(at('.omp'), { recursive: true, force: true });
      await apply();
      expect(read('.gitignore')).toBe([
        '# BEGIN sdd-mcp generated agent files', '.spec/reviews/',
        '.spec/specs/*/review/jev-review-*', '# END sdd-mcp generated agent files', '',
      ].join('\n'));
      expect(ignored('.claude/settings.local.json')).toBe(false);
      expect(ignored('.spec/reviews/jev-review-security-a.json')).toBe(true);
    });

    it('keeps unanchored directory ignores for nested surviving directories while dropping anchored rules', async () => {
      put('.gitignore', IGNORE_BLOCK);
      put('packages/demo/.claude/settings.local.json', '{}');
      put('packages/demo/.omp/mcp.json', '{}');
      put('packages/demo/.sdd-mcp/notes.txt', 'keep');
      put('packages/demo/.codex/config.toml', 'model = "gpt"');

      const report = await apply();
      expect(report.edited).toContainEqual({
        path: '.gitignore',
        detail: 'removed per-repository install directories from the sdd-mcp block (kept .claude/, .omp/, .sdd-mcp/ for surviving files)',
      });
      execFileSync('git', ['init', '-q'], { cwd: root });
      const ignored = (file: string): boolean => {
        try {
          execFileSync('git', ['check-ignore', '-q', file], { cwd: root });
          return true;
        } catch {
          return false;
        }
      };
      expect(ignored('packages/demo/.claude/settings.local.json')).toBe(true);
      expect(ignored('packages/demo/.omp/mcp.json')).toBe(true);
      expect(ignored('packages/demo/.sdd-mcp/notes.txt')).toBe(true);
      expect(ignored('.agents/skills/x')).toBe(false);
      expect(ignored('.codex/config.toml')).toBe(false);
      expect(ignored('packages/demo/.codex/config.toml')).toBe(false);
    });

    it('keeps directory ignores and finishes the report when readdir throws EACCES', async () => {
      put('.gitignore', IGNORE_BLOCK);
      put('.mcp.json', JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
      fs.mkdirSync(at('.claude'), { recursive: true });
      const readdir = fs.promises.readdir.bind(fs.promises);
      const spy = jest.spyOn(fs.promises, 'readdir').mockImplementation((async (...args: Parameters<typeof readdir>) => {
        if (String(args[0]) === at('.claude')) {
          const error = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          throw error;
        }
        return readdir(...args);
      }) as typeof fs.promises.readdir);
      try {
        const report = await apply();
        expect(report.deleted).toEqual(['.mcp.json']);
        expect(report.edited).toContainEqual({
          path: '.gitignore',
          detail: 'removed per-repository install directories from the sdd-mcp block (kept .agents/, .claude/, .omp/, .sdd-mcp/ for surviving files)',
        });
        expect(read('.gitignore')).toContain('.claude/');
        expect(read('.gitignore')).not.toContain('/.codex/');
      } finally {
        spy.mockRestore();
      }
    });

    it('keeps unanchored ignores for files nested inside managed directories and case-insensitive names', async () => {
      put('.gitignore', '# BEGIN sdd-mcp generated agent files\n.claude/\n.omp\n.codex/\n# END sdd-mcp generated agent files\n');
      put('.agents/skills/my-skill/.claude/settings.local.json', '{}');
      put('packages/demo/.OMP/mcp.json', '{}');

      const report = await apply();
      expect(report.edited).toContainEqual({
        path: '.gitignore',
        detail: 'removed per-repository install directories from the sdd-mcp block (kept .claude/, .omp/ for surviving files)',
      });
      execFileSync('git', ['init', '-q'], { cwd: root });
      const ignored = (file: string): boolean => {
        try {
          execFileSync('git', ['-c', 'core.ignorecase=true', 'check-ignore', '-q', file], { cwd: root });
          return true;
        } catch {
          return false;
        }
      };
      expect(ignored('.agents/skills/my-skill/.claude/settings.local.json')).toBe(true);
      expect(ignored('packages/demo/.OMP/mcp.json')).toBe(true);
      expect(read('.gitignore')).not.toContain('.codex/');
    });

    it('keeps ignore rules for uppercase root directories when core.ignorecase=true', async () => {
      put('.gitignore', '# BEGIN sdd-mcp generated agent files\n.claude/\n.agents/\n# END sdd-mcp generated agent files\n');
      put('.CLAUDE/settings.local.json', '{}');

      await apply();
      expect(read('.gitignore')).toContain('.claude/');
      expect(read('.gitignore')).not.toContain('.agents/');
      execFileSync('git', ['init', '-q'], { cwd: root });
      expect(() => execFileSync('git', ['-c', 'core.ignorecase=true', 'check-ignore', '-q', '.CLAUDE/settings.local.json'], { cwd: root })).not.toThrow();
    });

    it('finishes dry-run and apply with a report when .sdd-mcp/backups throws EACCES', async () => {
      put('.gitignore', IGNORE_BLOCK);
      put('.mcp.json', JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
      fs.mkdirSync(at('.sdd-mcp/backups'), { recursive: true });
      const readdir = fs.promises.readdir.bind(fs.promises);
      const spy = jest.spyOn(fs.promises, 'readdir').mockImplementation((async (...args: Parameters<typeof readdir>) => {
        if (String(args[0]) === at('.sdd-mcp/backups')) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return readdir(...args);
      }) as typeof fs.promises.readdir);
      try {
        const planned = await dryRun();
        expect(planned.failed).toEqual([]);
        expect(reasonFor(planned, '.sdd-mcp/backups')).toContain('unreadable installer backups');
        expect(planned.deleted).toEqual(['.mcp.json']);
        expect(read('.gitignore')).toContain('.sdd-mcp/');

        const applied = await apply();
        expect(applied.failed).toEqual([]);
        expect(reasonFor(applied, '.sdd-mcp/backups')).toContain('unreadable installer backups');
        expect(applied.deleted).toEqual(['.mcp.json']);
        expect(read('.gitignore')).toContain('.sdd-mcp/');
        expect(read('.gitignore')).not.toContain('/.codex/');
      } finally {
        spy.mockRestore();
      }
    });

    it('finishes dry-run and apply with a report when .sdd-mcp throws EACCES', async () => {
      put('.gitignore', IGNORE_BLOCK);
      put('.mcp.json', JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
      fs.mkdirSync(at('.sdd-mcp'), { recursive: true });
      const readdir = fs.promises.readdir.bind(fs.promises);
      const spy = jest.spyOn(fs.promises, 'readdir').mockImplementation((async (...args: Parameters<typeof readdir>) => {
        if (String(args[0]) === at('.sdd-mcp')) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return readdir(...args);
      }) as typeof fs.promises.readdir);
      try {
        const planned = await dryRun();
        expect(planned.failed).toEqual([]);
        expect(reasonFor(planned, '.sdd-mcp')).toContain('unreadable installer state');
        expect(planned.deleted).toEqual(['.mcp.json']);
        expect(read('.gitignore')).toContain('.sdd-mcp/');

        const applied = await apply();
        expect(applied.failed).toEqual([]);
        expect(reasonFor(applied, '.sdd-mcp')).toContain('unreadable installer state');
        expect(applied.deleted).toEqual(['.mcp.json']);
        expect(read('.gitignore')).toContain('.sdd-mcp/');
        expect(read('.gitignore')).not.toContain('/.codex/');
      } finally {
        spy.mockRestore();
      }
    });

    it('preserves partial markers and files without a block', async () => {
      const partial = '# BEGIN sdd-mcp generated agent files\n.claude/\n';
      put('.gitignore', partial);
      expect(reasonFor(await apply(), '.gitignore')).toContain('partial');
      expect(read('.gitignore')).toBe(partial);
      put('.gitignore', '.claude/\n');
      expect(await apply()).toMatchObject({ edited: [], preserved: [] });
    });
  });

  describe('legacy .agent links', () => {
    it('acquires install.lock even when .sdd-mcp is initially absent and leaves no leftover dir', async () => {
      const fresh = fs.mkdtempSync(path.join(fixture, 'fresh-'));
      fs.writeFileSync(path.join(fresh, '.mcp.json'), JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER } }));
      const originalWrite = fs.promises.unlink.bind(fs.promises);
      let lockExisted = false;
      const spy = jest.spyOn(fs.promises, 'unlink').mockImplementation(async file => {
        if (String(file) === path.join(fresh, '.mcp.json')) lockExisted = fs.existsSync(path.join(fresh, '.sdd-mcp/install.lock'));
        return originalWrite(file);
      });
      try {
        const report = await cli.run({ project: fresh, apply: true });
        expect(lockExisted).toBe(true);
        expect(report.deleted).toEqual(['.mcp.json']);
        expect(report.prunedDirectories).toEqual([]);
        expect(fs.existsSync(path.join(fresh, '.sdd-mcp'))).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    it('unlinks a link to a manifest-tracked custom directory only for the matching component', async () => {
      put('custom/skills/a/SKILL.md', 'edited');
      put('docs/missing.txt', 'keep');
      writeManifest({
        'custom/skills/a/SKILL.md': { sha256: sha('owned'), component: 'skills' },
        'docs/missing.txt': { sha256: sha('owned'), component: 'rules' },
      });
      fs.mkdirSync(at('.agent'));
      fs.symlinkSync('../custom/skills', at('.agent/workflows'));
      fs.symlinkSync('../docs', at('.agent/rules'));
      const report = await apply();
      expect(report.deleted).toContain('.agent/workflows');
      expect(reasonFor(report, '.agent/rules')).toContain('does not manage');
      expect(exists('.agent/workflows')).toBe(false);
      expect(exists('.agent/rules')).toBe(true);
      expect(read('custom/skills/a/SKILL.md')).toBe('edited');
    });

    it('does not treat a rules entry as a workflows link target', async () => {
      writeManifest({ 'docs/missing.txt': { sha256: sha('owned'), component: 'rules' } });
      fs.mkdirSync(at('docs'));
      fs.mkdirSync(at('.agent'));
      fs.symlinkSync('../docs', at('.agent/workflows'));
      const report = await apply();
      expect(report.deleted).toEqual([MANIFEST]);
      expect(reasonFor(report, '.agent/workflows')).toContain('does not manage');
      expect(fs.readlinkSync(at('.agent/workflows'))).toBe('../docs');
    });

    it('keeps links whose target path crosses a symlink', async () => {
      const outside = path.join(fixture, 'outside');
      fs.mkdirSync(path.join(outside, 'skills'), { recursive: true });
      fs.symlinkSync(outside, at('.claude'), 'dir');
      fs.mkdirSync(at('.agent'));
      fs.symlinkSync('../.claude/skills', at('.agent/workflows'));
      fs.mkdirSync(path.join(outside, 'nested'));
      fs.symlinkSync(path.join(outside, 'nested'), at('jump'), 'dir');
      fs.symlinkSync('../jump/../.agents/rules', at('.agent/rules'));
      const report = await apply();
      expect(report.deleted).toEqual([]);
      expect(reasonFor(report, '.agent/workflows')).toContain('symlink');
      expect(reasonFor(report, '.agent/rules')).toContain('ambiguous');
      expect(fs.readlinkSync(at('.agent/workflows'))).toBe('../.claude/skills');
      expect(fs.readlinkSync(at('.agent/rules'))).toBe('../jump/../.agents/rules');
    });

    it('keeps regular directories, unrelated links, and a symlinked .agent', async () => {
      put('.agent/workflows/mine.md', 'mine');
      put('docs/rules.md', 'docs');
      fs.symlinkSync('../docs', at('.agent/rules'));
      const report = await apply();
      expect(report.deleted).toEqual([]);
      expect(reasonFor(report, '.agent/rules')).toContain('does not manage');
      expect(read('.agent/workflows/mine.md')).toBe('mine');
      fs.renameSync(at('.agent'), at('real'));
      fs.unlinkSync(at('real/rules'));
      fs.symlinkSync('../.claude/rules', at('real/rules'));
      fs.symlinkSync('real', at('.agent'));
      expect((await apply()).deleted).toEqual([]);
      expect(fs.readlinkSync(at('real/rules'))).toBe('../.claude/rules');
    });
  });

  it('prunes only empty managed directories', async () => {
    for (const directory of ['.codex/guidance/rules', '.omp/extensions', '.claude/skills/mine', 'custom', '.agents/other']) {
      fs.mkdirSync(at(directory), { recursive: true });
    }
    const report = await apply();
    expect(report.prunedDirectories.sort()).toEqual(['.codex', '.codex/guidance', '.codex/guidance/rules', '.omp', '.omp/extensions']);
    expect(fs.readdirSync(root).sort()).toEqual(['.agents', '.claude', 'custom']);
  });

  it('prints grouped output and maps usage errors and conflicts to exit codes', async () => {
    const priorExit = process.exitCode;
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      put('.mcp.json', JSON.stringify({ mcpServers: { 'sdd-mcp': SERVER, other: { command: 'x' } } }));
      put('.codex/config.toml', '[broken\n');
      await mainCleanRepo(['--project', root]);
      expect(process.exitCode).toBe(0);
      const planned = log.mock.calls.flat().join('\n');
      for (const text of ['dry run', 'Would edit (1)', 'Preserved (needs your review) (1)', 'Untouched (.spec/)', 'clean-repo --apply']) {
        expect(planned).toContain(text);
      }
      log.mockClear();
      await mainCleanRepo(['--apply', '--project', root]);
      expect(process.exitCode).toBe(0);
      expect(log.mock.calls.flat().join('\n')).toMatch(/Edited \(1\)[\s\S]*setup-global/);
      await mainCleanRepo(['--apply', '--dry-run']);
      expect(process.exitCode).toBe(1);
      expect(error.mock.calls.flat().join('\n')).toContain('not both');
    } finally {
      process.exitCode = priorExit;
      log.mockRestore();
      error.mockRestore();
    }
  });
});
